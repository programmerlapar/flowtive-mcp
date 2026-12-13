import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { getDataLockPath, withFlowtiveDataLock } from "../dist/backup.js"
import { FlowtiveStore } from "../dist/store.js"

const execFileAsync = promisify(execFile)

delete process.env.FLOWTIVE_EXPORT_FILE
delete process.env.FLOWTIVE_MCP_READONLY

async function setup(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "flowtive-status-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dataDir = path.join(root, "data")
  await mkdir(dataDir)
  const projects = [
    { id: "project-a", key: "ALPHA", name: "Alpha", lead: { name: "Unassigned", avatar: "" } },
    { id: "project-b", key: "BETA", name: "Beta", lead: { name: "Unassigned", avatar: "" } },
    { id: "project-empty", key: "EMPTY", name: "Empty", lead: { name: "Unassigned", avatar: "" } },
  ]
  const columns = [
    { id: "a2", projectId: "project-a", status: "review", title: "Review", order: 1 },
    { id: "a1", projectId: "project-a", status: "todo", title: "To do", order: 0 },
    { id: "b1", projectId: "project-b", status: "shipped", title: "Shipped", order: 0 },
  ]
  const tasks = [
    {
      id: "task-a", key: "ALPHA-1", projectId: "project-a", title: "Existing",
      description: "", status: "todo", type: "task", priority: "medium", points: 0,
      assignee: { name: "Unassigned", avatar: "" }, order: 0,
    },
    {
      id: "task-orphan", key: "OLD-1", title: "Legacy task",
      description: "", status: "legacy", type: "task", priority: "medium", points: 0,
      assignee: { name: "Unassigned", avatar: "" },
    },
  ]
  for (const [name, value] of Object.entries({ projects, columns, tasks })) {
    await writeFile(path.join(dataDir, `${name}.json`), JSON.stringify(value))
  }
  return { dataDir, store: new FlowtiveStore({ dataDir }) }
}

// Pause one writer immediately before its collection write. If another writer is
// not blocked by the shared data lock, let it finish before the paused write.
async function interleaveWrite(matches, first, second) {
  const original = FlowtiveStore.prototype.writeCollection
  let release
  let reached
  let intercepted = false
  const gate = new Promise((resolve) => { release = resolve })
  const paused = new Promise((resolve) => { reached = resolve })
  FlowtiveStore.prototype.writeCollection = async function (name, value) {
    if (!intercepted && matches(name, value)) {
      intercepted = true
      reached()
      await gate
    }
    return original.call(this, name, value)
  }

  let timer
  let firstOperation
  let secondOperation
  try {
    firstOperation = first()
    await Promise.race([
      paused,
      firstOperation.then(() => { throw new Error("Expected write was not reached") }),
    ])
    secondOperation = second()
    await Promise.race([
      secondOperation,
      new Promise((resolve) => { timer = setTimeout(resolve, 250) }),
    ])
    release()
    return await Promise.all([firstOperation, secondOperation])
  } finally {
    clearTimeout(timer)
    release()
    await Promise.allSettled([firstOperation, secondOperation].filter(Boolean))
    FlowtiveStore.prototype.writeCollection = original
  }
}

test("creates tasks in the first project column by default or a valid custom column", async (t) => {
  const { store } = await setup(t)
  const first = await store.createTask({ projectId: "ALPHA", title: "First" })
  const review = await store.createTask({ projectId: "project-a", title: "Review", status: "review" })
  assert.equal(first.status, "todo")
  assert.equal(review.status, "review")
  assert.equal((await store.listTasks()).length, 4)
})

test("rejects invalid, empty, and other-project statuses on create without writing", async (t) => {
  const { store, dataDir } = await setup(t)
  const before = await readFile(path.join(dataDir, "tasks.json"), "utf8")
  for (const status of ["shipped", "TODO", "", "not-a-column"]) {
    await assert.rejects(
      store.createTask({ projectId: "ALPHA", title: "Invisible", status }),
      /status.*(todo.*review|review.*todo)/i,
    )
  }
  assert.equal(await readFile(path.join(dataDir, "tasks.json"), "utf8"), before)
})

test("does not invent a default status when the project has no columns", async (t) => {
  const { store } = await setup(t)
  for (const status of [undefined, "todo"]) {
    await assert.rejects(
      store.createTask({ projectId: "EMPTY", title: "Invisible", status }),
      /no (board )?columns/i,
    )
  }
  assert.equal((await store.listTasks()).length, 2)
})

test("validates status updates against the task's own board before changing any fields", async (t) => {
  const { store, dataDir } = await setup(t)
  const before = await readFile(path.join(dataDir, "tasks.json"), "utf8")
  await assert.rejects(
    store.updateTask("ALPHA-1", { title: "Changed", status: "shipped" }),
    /status.*(todo.*review|review.*todo)/i,
  )
  assert.equal(await readFile(path.join(dataDir, "tasks.json"), "utf8"), before)
  assert.deepEqual(await store.listMovementHistory(), [])
  const moved = await store.updateTask("ALPHA-1", { status: "review" })
  assert.equal(moved.status, "review")
  assert.deepEqual(
    (await store.listMovementHistory()).map(({ sourceStatus, destinationStatus }) => ({
      sourceStatus, destinationStatus,
    })),
    [{ sourceStatus: "todo", destinationStatus: "review" }],
  )
})

test("setting an unchanged valid status does not record a movement", async (t) => {
  const { store } = await setup(t)
  assert.equal((await store.updateTask("ALPHA-1", { status: "todo" })).status, "todo")
  assert.deepEqual(await store.listMovementHistory(), [])
})

test("allows non-status edits to legacy tasks but rejects status changes without a project", async (t) => {
  const { store } = await setup(t)
  assert.equal((await store.updateTask("OLD-1", { title: "Still editable" })).title, "Still editable")
  await assert.rejects(store.updateTask("OLD-1", { status: "todo" }), /project/i)
  assert.equal((await store.getTask("OLD-1")).status, "legacy")
})

test("concurrent task creation preserves all tasks and unique keys", async (t) => {
  const { store } = await setup(t)
  const created = await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      store.createTask({ projectId: "ALPHA", title: `Concurrent ${index}`, status: "todo" }),
    ),
  )
  assert.equal(new Set(created.map((task) => task.key)).size, 8)
  assert.equal((await store.listTasks()).length, 10)
})

test("task creation is serialized across separate processes", { timeout: 15000 }, async (t) => {
  const { store, dataDir } = await setup(t)
  const storeUrl = pathToFileURL(path.resolve("dist/store.js")).href
  const worker = `
    import { FlowtiveStore } from ${JSON.stringify(storeUrl)}
    const store = new FlowtiveStore({ dataDir: process.argv[1] })
    for (let i = 0; i < 4; i++) {
      await store.createTask({ projectId: "ALPHA", title: \`Worker \${process.argv[2]} - \${i}\` })
    }
  `
  await Promise.all(["one", "two"].map((name) =>
    execFileAsync(process.execPath, ["--input-type=module", "--eval", worker, dataDir, name], {
      timeout: 10000,
    }),
  ))
  const tasks = (await store.listTasks()).filter((task) => task.projectId === "project-a")
  assert.equal(tasks.length, 9)
  assert.equal(new Set(tasks.map((task) => task.key)).size, 9)
})

test("concurrent task updates preserve changes to different fields", async (t) => {
  const { store } = await setup(t)
  await Promise.all([
    store.updateTask("ALPHA-1", { title: "Updated title" }),
    store.updateTask("ALPHA-1", { status: "review" }),
  ])
  const task = await store.getTask("ALPHA-1")
  assert.equal(task.title, "Updated title")
  assert.equal(task.status, "review")
})

test("moving a task between sprints refreshes both sprint counts", async (t) => {
  const { store, dataDir } = await setup(t)
  const tasks = JSON.parse(await readFile(path.join(dataDir, "tasks.json"), "utf8"))
  tasks[0].sprintId = "sprint-old"
  tasks[0].status = "review"
  await writeFile(path.join(dataDir, "tasks.json"), JSON.stringify(tasks))
  const columns = JSON.parse(await readFile(path.join(dataDir, "columns.json"), "utf8"))
  columns[0].isDone = true
  await writeFile(path.join(dataDir, "columns.json"), JSON.stringify(columns))
  await writeFile(path.join(dataDir, "sprints.json"), JSON.stringify([
    { id: "sprint-old", totalTasks: 1, completedTasks: 1 },
    { id: "sprint-new", totalTasks: 0, completedTasks: 0 },
  ]))

  await store.updateTask("ALPHA-1", { sprintId: "sprint-new" })

  const counts = (await store.listSprints()).map(({ id, totalTasks, completedTasks }) => ({
    id, totalTasks, completedTasks,
  }))
  assert.deepEqual(counts, [
    { id: "sprint-old", totalTasks: 0, completedTasks: 0 },
    { id: "sprint-new", totalTasks: 1, completedTasks: 1 },
  ])
})

test("concurrent task deletions and creation preserve all completed operations", async (t) => {
  const { store } = await setup(t)
  const targets = await Promise.all(
    Array.from({ length: 5 }, (_, index) =>
      store.createTask({ projectId: "ALPHA", title: `Delete ${index}` }),
    ),
  )
  const [, created] = await Promise.all([
    Promise.all(targets.map((task) => store.deleteTask(task.id))),
    store.createTask({ projectId: "ALPHA", title: "Keep me" }),
  ])
  const tasks = await store.listTasks()
  assert.ok(tasks.some((task) => task.id === created.id))
  assert.ok(targets.every((target) => !tasks.some((task) => task.id === target.id)))
})

test("task deletion cannot overwrite a concurrent task creation", { timeout: 5000 }, async (t) => {
  const { store } = await setup(t)
  const [, created] = await interleaveWrite(
    (name, value) => name === "tasks" && !value.some((task) => task.id === "task-a"),
    () => store.deleteTask("ALPHA-1"),
    () => store.createTask({ projectId: "ALPHA", title: "Keep me" }),
  )
  const tasks = await store.listTasks()
  assert.ok(tasks.some((task) => task.id === created.id))
  assert.ok(!tasks.some((task) => task.id === "task-a"))
})

test("deleting a label concurrently with task creation preserves new tasks", async (t) => {
  const { store, dataDir } = await setup(t)
  const label = { id: "label-a", name: "Test", color: "blue" }
  const tasks = JSON.parse(await readFile(path.join(dataDir, "tasks.json"), "utf8"))
  tasks[0].labels = [label.id]
  await writeFile(path.join(dataDir, "labels.json"), JSON.stringify([label]))
  await writeFile(path.join(dataDir, "tasks.json"), JSON.stringify(tasks))

  const [, created] = await interleaveWrite(
    (name, value) => name === "tasks" &&
      value.some((task) => task.id === "task-a" && !task.labels.includes(label.id)),
    () => store.deleteLabel(label.id),
    () => store.createTask({ projectId: "ALPHA", title: "Keep me" }),
  )
  const remaining = await store.listTasks()
  assert.ok(remaining.some((entry) => entry.id === created.id))
  assert.deepEqual((await store.getTask("ALPHA-1")).labels, [])
  assert.deepEqual(await store.listLabels(), [])
})

test("label deletion cannot overwrite a concurrently created label", async (t) => {
  const { store, dataDir } = await setup(t)
  await writeFile(path.join(dataDir, "labels.json"), JSON.stringify([
    { id: "label-a", name: "Old label", color: "blue" },
  ]))
  const [, created] = await interleaveWrite(
    (name, value) => name === "labels" && !value.some((label) => label.id === "label-a"),
    () => store.deleteLabel("label-a"),
    () => store.createLabel({ name: "New label" }),
  )
  const labels = await store.listLabels()
  assert.deepEqual(labels.map((label) => label.id), [created.id])
})

test("task writes reject stale label IDs without changing task data", async (t) => {
  const { store, dataDir } = await setup(t)
  await writeFile(path.join(dataDir, "labels.json"), JSON.stringify([
    { id: "label-a", name: "Old label", color: "blue" },
  ]))
  await store.deleteLabel("label-a")
  const before = await readFile(path.join(dataDir, "tasks.json"), "utf8")
  await assert.rejects(
    store.createTask({ projectId: "ALPHA", title: "Not created", labels: ["label-a"] }),
    /label not found/i,
  )
  await assert.rejects(
    store.updateTask("ALPHA-1", { title: "Not changed", labels: ["label-a"] }),
    /label not found/i,
  )
  assert.equal(await readFile(path.join(dataDir, "tasks.json"), "utf8"), before)
})

test("label assignment racing deletion cannot persist a stale label", { timeout: 5000 }, async (t) => {
  const { store, dataDir } = await setup(t)
  await writeFile(path.join(dataDir, "labels.json"), JSON.stringify([
    { id: "label-a", name: "Old label", color: "blue" },
  ]))
  const original = FlowtiveStore.prototype.listLabels
  let reached
  let release
  let intercepted = false
  const paused = new Promise((resolve) => { reached = resolve })
  const gate = new Promise((resolve) => { release = resolve })
  FlowtiveStore.prototype.listLabels = async function (...args) {
    const labels = await original.call(this, ...args)
    if (!intercepted) {
      intercepted = true
      reached()
      await gate
    }
    return labels
  }

  let timer
  let assignment
  let deletion
  try {
    assignment = store.assignLabelsToTask({ taskIdOrKey: "ALPHA-1", labelIdsOrNames: ["Old label"] })
    await Promise.race([
      paused,
      assignment.then(() => { throw new Error("Expected label lookup was not reached") }),
    ])
    deletion = new FlowtiveStore({ dataDir }).deleteLabel("label-a")
    await Promise.race([
      deletion,
      new Promise((resolve) => { timer = setTimeout(resolve, 250) }),
    ])
    release()
    const [assigned, deleted] = await Promise.allSettled([assignment, deletion])
    assert.equal(deleted.status, "fulfilled")
    if (assigned.status === "rejected") {
      assert.match(assigned.reason.message, /label not found/i)
    }
  } finally {
    clearTimeout(timer)
    release()
    await Promise.allSettled([assignment, deletion].filter(Boolean))
    FlowtiveStore.prototype.listLabels = original
  }
  assert.deepEqual((await store.getTask("ALPHA-1")).labels ?? [], [])
  assert.deepEqual(await store.listLabels(), [])
})

test("legacy tasks with missing labels can be edited or have labels cleared", async (t) => {
  const { store, dataDir } = await setup(t)
  const tasks = JSON.parse(await readFile(path.join(dataDir, "tasks.json"), "utf8"))
  tasks[0].labels = ["missing-legacy-label"]
  await writeFile(path.join(dataDir, "tasks.json"), JSON.stringify(tasks))
  assert.equal((await store.updateTask("ALPHA-1", { title: "Still editable" })).title, "Still editable")
  assert.deepEqual((await store.updateTask("ALPHA-1", { labels: [] })).labels, [])
})

test("project creation cannot overwrite a concurrently created column", async (t) => {
  const { store } = await setup(t)
  const [project, column] = await interleaveWrite(
    (name, value) => name === "columns" &&
      value.some((entry) => entry.key?.startsWith("GAMMA-COL-")),
    () => store.createProject({ key: "GAMMA", name: "Gamma" }),
    () => store.createColumn({ projectIdOrKey: "ALPHA", title: "Testing" }),
  )
  const columns = await store.listColumns()
  assert.ok(columns.some((entry) => entry.id === column.id))
  assert.equal(columns.filter((entry) => entry.projectId === project.id).length, 3)
})

test("concurrent board creation preserves project columns and unique status keys", async (t) => {
  const { store } = await setup(t)
  const [project, columns] = await Promise.all([
    store.createProject({ key: "GAMMA", name: "Gamma" }),
    Promise.all(Array.from({ length: 4 }, () =>
      store.createColumn({ projectIdOrKey: "ALPHA", title: "Testing" }),
    )),
  ])
  const saved = await store.listColumns()
  assert.ok(columns.every((column) => saved.some((entry) => entry.id === column.id)))
  assert.equal(new Set(columns.map((column) => column.status)).size, columns.length)
  assert.equal(saved.filter((column) => column.projectId === project.id).length, 3)
})

test("externally locked stores can perform board, label, and task writes without reacquiring the lock", { timeout: 5000 }, async (t) => {
  const { dataDir } = await setup(t)
  const store = new FlowtiveStore({ dataDir, skipWriteLock: true })
  await withFlowtiveDataLock(getDataLockPath(dataDir), async () => {
    const project = await store.createProject({ key: "GAMMA", name: "Gamma" })
    const column = await store.createColumn({ projectIdOrKey: "GAMMA", title: "Testing" })
    const label = await store.createLabel({ name: "Test", projectIdOrKey: "GAMMA" })
    const task = await store.createTask({ projectId: project.id, title: "Test", labels: [label.id] })
    assert.equal((await store.updateTask(task.id, { status: column.status })).status, column.status)
    assert.equal((await store.deleteLabel(label.id)).removedFromTasks, 1)
    await store.deleteTask(task.id)
    assert.equal(await store.getTask(task.id), undefined)
  })
})
