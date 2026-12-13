import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

async function connect(t, { args = [], env = {} } = {}) {
  const client = new Client({ name: "flowtive-test", version: "1.0.0" })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve("dist/index.js"), ...args],
    env: { ...process.env, FLOWTIVE_DATA_DIR: "", FLOWTIVE_EXPORT_FILE: "", FLOWTIVE_MCP_READONLY: "", ...env },
    stderr: "pipe",
  })
  await client.connect(transport)
  t.after(() => client.close())
  return client
}

async function call(client, name, args = {}) {
  return client.callTool({ name, arguments: args })
}

function content(result) {
  return result.content.map((entry) => entry.text || "").join("\n")
}

function cleanupDemo(t, source) {
  const root = path.dirname(source.path)
  assert.equal(source.path, path.join(root, "data"))
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
  assert.match(path.basename(root), /^flowtive-mcp-demo-[a-zA-Z0-9]+$/)
  t.after(() => rm(root, { recursive: true, force: true }))
}

test("demo runs a real stdio task workflow without using configured Flowtive data", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "flowtive-demo-test-"))
  t.after(() => rm(home, { recursive: true, force: true }))
  const realDataDir = path.join(home, "real-data")
  await mkdir(realDataDir)
  const realTasksFile = path.join(realDataDir, "tasks.json")
  const realTasks = '[{"id":"real-task","title":"Private"}]'
  await writeFile(realTasksFile, realTasks)
  const exportFile = path.join(home, "real-export.json")
  await writeFile(exportFile, JSON.stringify({ projects: [{ id: "real", name: "Private" }] }))
  const original = await readFile(exportFile, "utf8")
  const client = await connect(t, {
    args: ["--demo"],
    env: { FLOWTIVE_DATA_DIR: realDataDir, FLOWTIVE_EXPORT_FILE: exportFile },
  })
  const source = JSON.parse(content(await call(client, "flowtive_resolve_data_dir")))
  assert.equal(source.sourceMode, "directory")
  assert.notEqual(source.path, home)
  cleanupDemo(t, source)

  const projects = JSON.parse(content(await call(client, "flowtive_list_projects")))
  assert.ok(projects.some((project) => project.key === "DEMO"))
  const columns = JSON.parse(content(await call(client, "flowtive_list_columns", { projectIdOrKey: "DEMO" })))
  assert.deepEqual(columns.map((column) => column.status), ["todo", "in-progress", "done"])

  const labelResult = await call(client, "flowtive_create_label", { name: "Demo tag" })
  assert.notEqual(labelResult.isError, true, content(labelResult))
  const label = JSON.parse(content(labelResult))
  const created = await call(client, "flowtive_create_task", {
    projectIdOrKey: "DEMO", title: "Try the demo", status: "todo",
    type: "task", priority: "medium", points: 0, labels: ["Demo tag"],
  })
  assert.notEqual(created.isError, true, content(created))
  const task = JSON.parse(content(created))
  assert.deepEqual(task.labels, [label.id])
  const cleared = await call(client, "flowtive_update_task", { taskIdOrKey: task.key, labels: [] })
  assert.deepEqual(JSON.parse(content(cleared)).labels, [])
  const assigned = await call(client, "flowtive_assign_labels_to_task", { taskIdOrKey: task.key, labels: ["Demo tag"] })
  assert.deepEqual(JSON.parse(content(assigned)).labels, [label.id])
  const removed = await call(client, "flowtive_delete_label", { labelIdOrName: label.id })
  assert.notEqual(removed.isError, true, content(removed))
  const withoutLabel = await call(client, "flowtive_get_task", { taskIdOrKey: task.key })
  assert.deepEqual(JSON.parse(content(withoutLabel)).labels, [])
  const invalidCreate = await call(client, "flowtive_create_task", {
    projectIdOrKey: "DEMO", title: "Not created", status: "missing",
    type: "task", priority: "medium", points: 0,
  })
  assert.equal(invalidCreate.isError, true)
  const invalidSprintCreate = await call(client, "flowtive_create_task_in_sprint", {
    projectIdOrKey: "DEMO", title: "Not created in sprint", status: "missing",
    type: "task", priority: "medium", points: 0,
  })
  assert.equal(invalidSprintCreate.isError, true)
  const invalidUpdate = await call(client, "flowtive_update_task", {
    taskIdOrKey: task.key, title: "Not changed", status: "missing",
  })
  assert.equal(invalidUpdate.isError, true)
  const invalid = await call(client, "flowtive_move_task", { taskIdOrKey: task.key, status: "missing" })
  assert.equal(invalid.isError, true)
  assert.match(content(invalid), /todo.*in-progress.*done/i)
  const unchanged = await call(client, "flowtive_get_task", { taskIdOrKey: task.key })
  assert.equal(JSON.parse(content(unchanged)).title, "Try the demo")
  const moved = await call(client, "flowtive_move_task", { taskIdOrKey: task.key, status: "in-progress" })
  assert.equal(JSON.parse(content(moved)).status, "in-progress")
  const history = await call(client, "flowtive_list_movement_history")
  assert.match(content(history), /in-progress/)
  assert.equal(await readFile(exportFile, "utf8"), original)
  assert.equal(await readFile(realTasksFile, "utf8"), realTasks)

  const freshClient = await connect(t, { args: ["--demo"] })
  const freshSource = JSON.parse(content(await call(freshClient, "flowtive_resolve_data_dir")))
  cleanupDemo(t, freshSource)
  assert.notEqual(freshSource.path, source.path)
  const freshTasks = JSON.parse(content(await call(freshClient, "flowtive_list_tasks", { projectIdOrKey: "DEMO" })))
  assert.equal(freshTasks.count, 2)
})

test("demo respects an explicit read-only setting", async (t) => {
  const client = await connect(t, { args: ["--demo"], env: { FLOWTIVE_MCP_READONLY: "true" } })
  const source = JSON.parse(content(await call(client, "flowtive_resolve_data_dir")))
  cleanupDemo(t, source)
  assert.equal(source.readOnly, true)
  const result = await call(client, "flowtive_create_task", {
    projectIdOrKey: "DEMO", title: "Not created", status: "todo",
    type: "task", priority: "medium", points: 0,
  })
  assert.equal(result.isError, true)
  assert.match(content(result), /read.only/i)
  const tasks = JSON.parse(content(await call(client, "flowtive_list_tasks", { projectIdOrKey: "DEMO" })))
  assert.equal(tasks.count, 2)
})

test("read-only mode blocks backup restore before touching data", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "flowtive-readonly-test-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dataDir = path.join(root, "data")
  await mkdir(dataDir)
  const tasksFile = path.join(dataDir, "tasks.json")
  await writeFile(tasksFile, "[]")
  const writer = await connect(t, { env: { FLOWTIVE_DATA_DIR: dataDir } })
  const backupResult = await call(writer, "flowtive_create_backup")
  assert.notEqual(backupResult.isError, true, content(backupResult))
  const backupPath = JSON.parse(content(backupResult)).path
  const current = '[{"id":"keep-current-data"}]'
  await writeFile(tasksFile, current)
  const client = await connect(t, { env: { FLOWTIVE_DATA_DIR: dataDir, FLOWTIVE_MCP_READONLY: "true" } })
  const update = await call(client, "flowtive_update_task", {
    taskIdOrKey: "keep-current-data", title: "Must not be saved",
  })
  assert.equal(update.isError, true)
  assert.match(content(update), /read.only/i)
  assert.equal(await readFile(tasksFile, "utf8"), current)
  const result = await call(client, "flowtive_restore_backup", { backupPath })
  assert.equal(result.isError, true)
  assert.match(content(result), /read.only/i)
  assert.equal(await readFile(tasksFile, "utf8"), current)
  const backup = await call(client, "flowtive_create_backup")
  assert.equal(backup.isError, true)
  assert.match(content(backup), /read.only/i)
})

test("export-file mode rejects task writes and filesystem backup operations", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "flowtive-export-test-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const exportFile = path.join(root, "snapshot.json")
  const snapshot = {}
  for (const name of ["projects", "columns", "tasks"]) {
    snapshot[name] = JSON.parse(await readFile(path.resolve(`examples/demo-data/${name}.json`), "utf8"))
  }
  const original = JSON.stringify(snapshot)
  await writeFile(exportFile, original)
  const client = await connect(t, { env: { FLOWTIVE_EXPORT_FILE: exportFile } })
  const source = JSON.parse(content(await call(client, "flowtive_resolve_data_dir")))
  assert.equal(source.sourceMode, "export-file")
  assert.equal(source.readOnly, true)

  const created = await call(client, "flowtive_create_task", {
    projectIdOrKey: "DEMO", title: "Not created", status: "todo",
    type: "task", priority: "medium", points: 0,
  })
  assert.equal(created.isError, true)
  assert.match(content(created), /export.file.*(write|mode)|cannot write/i)
  for (const [name, args] of [
    ["flowtive_create_backup", {}],
    ["flowtive_restore_backup", { backupPath: path.join(root, "nonexistent") }],
  ]) {
    const result = await call(client, name, args)
    assert.equal(result.isError, true)
    assert.match(content(result), /export.file/i)
  }
  assert.equal(await readFile(exportFile, "utf8"), original)
})
