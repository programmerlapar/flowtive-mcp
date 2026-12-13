import fs from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import type {
  Column,
  FlowtiveCollection,
  Label,
  LabelColor,
  Project,
  ProjectType,
  ProjectUser,
  Sprint,
  Task,
  TaskComment,
  TaskMovementHistoryEntry,
  User,
} from "./types.js"
import {
  type FlowtiveDataSource,
  isExportFileReadOnly,
  isReadOnlyMode,
  resolveDataSource,
} from "./paths.js"
import { getDataLockPath, withFlowtiveDataLock } from "./backup.js"

export type FlowtiveWriteLockMode = "internal" | "external"

const MOVEMENT_HISTORY_LIMIT = 50

function validateTaskStatus(projectId: string | undefined, status: string, columns: Column[]): void {
  if (!projectId) {
    throw new Error("Cannot change task status: the task has no project.")
  }
  const projectColumns = columns
    .filter((column) => column.projectId === projectId)
    .sort((a, b) => a.order - b.order)
  if (projectColumns.length === 0) {
    throw new Error("Cannot set task status: this project has no board columns. Create a column first.")
  }
  if (!projectColumns.some((column) => column.status === status)) {
    const statuses = projectColumns.map((column) => column.status).join(", ")
    throw new Error(`Invalid task status "${status}". Valid status keys for this project: ${statuses}. Use flowtive_list_columns to inspect the board.`)
  }
}

type FlowtiveStoreOptions = {
  dataDir?: string
  exportFile?: string
  skipWriteLock?: boolean
}

function parseExportCollection<T>(value: unknown): T[] {
  if (value === null || value === undefined) {
    return []
  }

  if (typeof value === "string") {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  }

  return Array.isArray(value) ? (value as T[]) : []
}

function parseExportScalar<T>(value: unknown): T | null {
  if (value === null || value === undefined) {
    return null
  }

  if (typeof value === "string") {
    return JSON.parse(value) as T
  }

  if (typeof value === "object") {
    return value as T
  }

  return null
}

export class FlowtiveStore {
  private readonly source: FlowtiveDataSource
  private readonly writeLockMode: FlowtiveWriteLockMode
  private exportCache: Partial<Record<FlowtiveCollection, unknown[]>> | null = null
  private exportCompany: unknown | null | undefined = undefined

  constructor(options?: FlowtiveStoreOptions) {
    this.source = resolveDataSource(options)
    this.writeLockMode = options?.skipWriteLock ? "external" : "internal"
  }

  getDataSource(): FlowtiveDataSource {
    return this.source
  }

  getDataDir(): string {
    return this.source.path
  }

  getWriteLockMode(): FlowtiveWriteLockMode {
    return this.writeLockMode
  }

  private async withInternalDataLock<T>(callback: (store: FlowtiveStore) => Promise<T>): Promise<T> {
    return withFlowtiveDataLock(getDataLockPath(this.source.path), () =>
      callback(new FlowtiveStore({ dataDir: this.source.path, skipWriteLock: true }))
    )
  }

  async readCollection<T>(name: FlowtiveCollection): Promise<T[]> {
    if (this.source.mode === "export-file") {
      const cache = await this.loadExportCache()
      return (cache[name] as T[] | undefined) || []
    }

    const filePath = this.filePath(name)

    const read = async () => {
      try {
        const raw = await fs.readFile(filePath, "utf8")
        const parsed = JSON.parse(raw)
        return Array.isArray(parsed) ? (parsed as T[]) : []
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return []
        }
        throw error
      }
    }
    return this.writeLockMode === "external"
      ? read()
      : withFlowtiveDataLock(getDataLockPath(this.source.path), read)
  }

  async writeCollection<T>(name: FlowtiveCollection, value: T[]): Promise<void> {
    if (isExportFileReadOnly(this.source)) {
      throw new Error(
        "Cannot write in export-file mode. Re-export from Flowtive or use the desktop app data directory."
      )
    }

    if (isReadOnlyMode()) {
      throw new Error("Flowtive MCP is running in read-only mode (FLOWTIVE_MCP_READONLY=true)")
    }

    const filePath = this.filePath(name)
    const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
    const payload = JSON.stringify(value, null, 2)

    const write = async () => {
      try {
        await fs.writeFile(tempPath, payload, "utf8")
        await fs.rename(tempPath, filePath)
      } catch (error) {
        await fs.rm(tempPath, { force: true })
        throw error
      }
    }
    if (this.writeLockMode === "external") {
      await write()
    } else {
      await withFlowtiveDataLock(getDataLockPath(this.source.path), write)
    }
  }

  async listProjects(): Promise<Project[]> {
    return this.readCollection<Project>("projects")
  }

  async listTasks(): Promise<Task[]> {
    return this.readCollection<Task>("tasks")
  }

  async listSprints(): Promise<Sprint[]> {
    return this.readCollection<Sprint>("sprints")
  }

  async listColumns(): Promise<Column[]> {
    return this.readCollection<Column>("columns")
  }

  async listLabels(projectIdOrKey?: string): Promise<Label[]> {
    const labels = await this.readCollection<Label>("labels")
    if (!projectIdOrKey) {
      return labels
    }

    const project = await this.getProject(projectIdOrKey)
    if (!project) {
      throw new Error(`Project not found: ${projectIdOrKey}`)
    }

    return labels.filter((label) => !label.projectId || label.projectId === project.id)
  }

  async getLabel(labelIdOrName: string): Promise<Label | undefined> {
    const labels = await this.listLabels()
    const needle = labelIdOrName.toLowerCase()
    return labels.find((label) => label.id === labelIdOrName || label.name.toLowerCase() === needle)
  }

  async createLabel(input: {
    name: string
    color?: LabelColor
    projectIdOrKey?: string
  }): Promise<Label> {
    if (this.source.mode === "directory" && this.writeLockMode === "internal") {
      return this.withInternalDataLock((store) => store.createLabel(input))
    }

    const [labels, project, allLabels] = await Promise.all([
      this.listLabels(),
      input.projectIdOrKey ? this.getProject(input.projectIdOrKey) : undefined,
      this.readCollection<Label>("labels"),
    ])

    if (input.projectIdOrKey && !project) {
      throw new Error(`Project not found: ${input.projectIdOrKey}`)
    }

    const name = input.name.trim()
    if (!name) {
      throw new Error("Label name cannot be empty.")
    }

    const projectId = project?.id
    const existing = labels.find(
      (label) =>
        label.name.toLowerCase() === name.toLowerCase() &&
        (label.projectId || "") === (projectId || "")
    )
    if (existing) {
      return existing
    }

    const now = new Date().toISOString()
    const newLabel: Label = {
      id: randomUUID(),
      name,
      color: input.color || "slate",
      projectId,
      createdAt: now,
      updatedAt: now,
    }

    await this.writeCollection("labels", [...allLabels, newLabel])
    return newLabel
  }

  async deleteLabel(
    labelIdOrName: string
  ): Promise<{ deleted: boolean; removedFromTasks: number }> {
    if (this.source.mode === "directory" && this.writeLockMode === "internal") {
      return this.withInternalDataLock((store) => store.deleteLabel(labelIdOrName))
    }

    const [labels, tasks] = await Promise.all([
      this.readCollection<Label>("labels"),
      this.listTasks(),
    ])
    const match = labels.find((label) => label.id === labelIdOrName || label.name === labelIdOrName)
    if (!match) {
      throw new Error(`Label not found: ${labelIdOrName}`)
    }

    const nextLabels = labels.filter((label) => label.id !== match.id)
    await this.writeCollection("labels", nextLabels)

    let removedFromTasks = 0
    let tasksChanged = false
    const nextTasks = tasks.map((task) => {
      if (task.labels && task.labels.includes(match.id)) {
        tasksChanged = true
        removedFromTasks += 1
        return { ...task, labels: task.labels.filter((id) => id !== match.id) }
      }
      return task
    })
    if (tasksChanged) {
      await this.writeCollection("tasks", nextTasks)
    }

    return { deleted: true, removedFromTasks }
  }

  async assignLabelsToTask(input: {
    taskIdOrKey: string
    labelIdsOrNames: string[]
  }): Promise<Task> {
    const [task, allLabels] = await Promise.all([
      this.getTask(input.taskIdOrKey),
      this.listLabels(),
    ])
    if (!task) {
      throw new Error(`Task not found: ${input.taskIdOrKey}`)
    }

    const byIdOrName = new Map<string, Label>()
    for (const label of allLabels) {
      if (label.projectId && label.projectId !== task.projectId) {
        continue
      }
      byIdOrName.set(label.id, label)
      byIdOrName.set(label.name.toLowerCase(), label)
    }

    const resolved: string[] = []
    for (const ref of input.labelIdsOrNames) {
      const label = byIdOrName.get(ref) || byIdOrName.get(ref.toLowerCase())
      if (!label) {
        throw new Error(`Label not found: ${ref}`)
      }
      if (!resolved.includes(label.id)) {
        resolved.push(label.id)
      }
    }

    return this.updateTask(input.taskIdOrKey, { labels: resolved })
  }

  async listMovementHistory(limit: number = 50): Promise<TaskMovementHistoryEntry[]> {
    const history = await this.readCollection<TaskMovementHistoryEntry>("taskMovementHistory")
    return [...history]
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, limit)
  }

  async createColumn(input: {
    projectIdOrKey: string
    title: string
    status?: string
    color?: string
    isDone?: boolean
  }): Promise<Column> {
    if (this.source.mode === "directory" && this.writeLockMode === "internal") {
      return this.withInternalDataLock((store) => store.createColumn(input))
    }

    const [project, columns] = await Promise.all([
      this.getProject(input.projectIdOrKey),
      this.listColumns(),
    ])

    if (!project) {
      throw new Error(`Project not found: ${input.projectIdOrKey}`)
    }

    const title = input.title.trim()
    if (!title) {
      throw new Error("Column title cannot be empty.")
    }

    const projectColumns = columns
      .filter((column) => column.projectId === project.id)
      .sort((a, b) => a.order - b.order)
    const baseStatus =
      (input.status?.trim() || title)
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, "")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "") || `column-${projectColumns.length + 1}`

    let status = baseStatus
    let statusCounter = 1
    while (projectColumns.some((column) => column.status === status)) {
      status = `${baseStatus}-${statusCounter}`
      statusCounter += 1
    }

    const columnNumbers = projectColumns
      .map((column) => column.key?.match(new RegExp(`^${project.key}-COL-(\\d+)$`, "i")))
      .map((match) => (match ? Number.parseInt(match[1], 10) : 0))
      .filter((value) => Number.isFinite(value))
    const nextColumnNumber = Math.max(projectColumns.length, ...columnNumbers, 0) + 1
    const now = new Date().toISOString()
    const newColumn: Column = {
      id: randomUUID(),
      key: `${project.key}-COL-${nextColumnNumber}`,
      title,
      status,
      order: projectColumns.length,
      projectId: project.id,
      color: input.color?.trim() || undefined,
      isDone: input.isDone === true ? true : undefined,
    }

    // Enforce one "done" column per board: creating a done column clears others in the same project
    const nextColumns = newColumn.isDone
      ? columns.map((column) =>
          column.projectId === project.id && column.isDone ? { ...column, isDone: false } : column
        )
      : columns

    await this.writeCollection("columns", [...nextColumns, newColumn])
    return newColumn
  }

  async getProject(projectIdOrKey: string): Promise<Project | undefined> {
    const projects = await this.listProjects()
    const needle = projectIdOrKey.toLowerCase()
    return projects.find(
      (project) => project.id === projectIdOrKey || project.key.toLowerCase() === needle
    )
  }

  async getTask(taskIdOrKey: string): Promise<Task | undefined> {
    const tasks = await this.listTasks()
    const needle = taskIdOrKey.toLowerCase()
    return tasks.find((task) => task.id === taskIdOrKey || task.key?.toLowerCase() === needle)
  }

  async listTaskComments(taskIdOrKey: string): Promise<TaskComment[]> {
    const task = await this.getTask(taskIdOrKey)
    if (!task) {
      throw new Error(`Task not found: ${taskIdOrKey}`)
    }

    return task.comments || []
  }

  async getTaskComment(taskIdOrKey: string, commentId: string): Promise<TaskComment | undefined> {
    const comments = await this.listTaskComments(taskIdOrKey)
    return comments.find((comment) => comment.id === commentId)
  }

  async createTask(input: {
    projectId: string
    title: string
    description?: string
    status?: string
    type?: Task["type"]
    priority?: Task["priority"]
    points?: number
    sprintId?: string
    assigneeName?: string
    assigneeUserId?: string
    labels?: string[]
  }): Promise<Task> {
    if (this.source.mode === "directory" && this.writeLockMode === "internal") {
      return this.withInternalDataLock((store) => store.createTask(input))
    }

    const [project, tasks, columns] = await Promise.all([
      this.getProject(input.projectId),
      this.listTasks(),
      this.listColumns(),
    ])

    if (!project) {
      throw new Error(`Project not found: ${input.projectId}`)
    }

    const projectColumns = columns
      .filter((column) => column.projectId === project.id)
      .sort((a, b) => a.order - b.order)

    const status = input.status ?? projectColumns[0]?.status
    if (status === undefined) {
      throw new Error("Cannot create task: this project has no board columns. Create a column first.")
    }
    validateTaskStatus(project.id, status, columns)
    await this.validateTaskLabelIds(input.labels)

    const tasksInColumn = tasks.filter(
      (task) => task.projectId === project.id && task.status === status
    )
    const highestOrder =
      tasksInColumn.length > 0 ? Math.max(...tasksInColumn.map((task) => task.order || 0)) : -1

    const sequenceNumber = this.getNextTaskSequenceNumber(tasks, project.key)
    const now = new Date().toISOString()
    let assigneeUserId = input.assigneeUserId || project.lead.userId
    let assigneeName = input.assigneeName || project.lead.name || "Unassigned"
    let assigneeAvatar = project.lead.avatar || ""
    let assigneeAvatarType: string | undefined = project.lead.avatarType

    if (input.assigneeUserId) {
      const users = await this.listUsers()
      const assignee = users.find((user) => user.id === input.assigneeUserId)
      if (assignee) {
        assigneeName = assignee.fullName
        assigneeAvatar = assignee.avatar || ""
        assigneeAvatarType = assignee.avatarType
        assigneeUserId = assignee.id
      }
    }

    const newTask: Task = {
      id: randomUUID(),
      key: `${project.key}-${sequenceNumber}`,
      title: input.title.trim(),
      description: input.description?.trim() || "",
      status,
      type: input.type || "task",
      priority: input.priority || "medium",
      points: input.points ?? 0,
      assignee: {
        name: assigneeName,
        avatar: assigneeAvatar,
        avatarType: assigneeAvatarType,
        userId: assigneeUserId,
      },
      order: highestOrder + 1,
      sprintId: input.sprintId,
      projectId: project.id,
      labels: input.labels,
      createdAt: now,
      updatedAt: now,
    }

    await this.writeCollection("tasks", [...tasks, newTask])

    if (newTask.sprintId) {
      await this.refreshSprintCounts(newTask.sprintId)
    }

    return newTask
  }

  async updateTask(
    taskIdOrKey: string,
    patch: Partial<
      Pick<
        Task,
        | "title"
        | "description"
        | "status"
        | "type"
        | "priority"
        | "points"
        | "sprintId"
        | "assignee"
        | "labels"
      >
    >
  ): Promise<Task> {
    if (this.source.mode === "directory" && this.writeLockMode === "internal") {
      return this.withInternalDataLock((store) => store.updateTask(taskIdOrKey, patch))
    }

    const tasks = await this.listTasks()
    const existing = tasks.find(
      (task) => task.id === taskIdOrKey || task.key?.toLowerCase() === taskIdOrKey.toLowerCase()
    )

    if (!existing) {
      throw new Error(`Task not found: ${taskIdOrKey}`)
    }

    if (patch.status !== undefined) {
      validateTaskStatus(existing.projectId, patch.status, await this.listColumns())
    }
    await this.validateTaskLabelIds(patch.labels)

    const previousSprintId = existing.sprintId
    const now = new Date().toISOString()

    const definedPatch = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined)
    )

    const updated: Task = {
      ...existing,
      ...definedPatch,
      updatedAt: now,
    }

    const nextTasks = tasks.map((task) => (task.id === existing.id ? updated : task))
    await this.writeCollection("tasks", nextTasks)

    if (existing.status !== updated.status) {
      await this.recordTaskMovement(existing.id, existing.status, updated.status, now)
    }

    const sprintIds = new Set([previousSprintId, updated.sprintId].filter(Boolean) as string[])
    for (const sprintId of sprintIds) {
      await this.refreshSprintCounts(sprintId)
    }

    return updated
  }

  async deleteTask(taskIdOrKey: string): Promise<void> {
    if (this.source.mode === "directory" && this.writeLockMode === "internal") {
      return this.withInternalDataLock((store) => store.deleteTask(taskIdOrKey))
    }

    const tasks = await this.listTasks()
    const existing = tasks.find(
      (task) => task.id === taskIdOrKey || task.key?.toLowerCase() === taskIdOrKey.toLowerCase()
    )

    if (!existing) {
      throw new Error(`Task not found: ${taskIdOrKey}`)
    }

    await this.writeCollection(
      "tasks",
      tasks.filter((task) => task.id !== existing.id)
    )

    if (existing.sprintId) {
      await this.refreshSprintCounts(existing.sprintId)
    }
  }

  async listUsers(): Promise<User[]> {
    return this.readCollection<User>("users")
  }

  async getUser(userIdOrUsername: string): Promise<User | undefined> {
    const users = await this.listUsers()
    const needle = userIdOrUsername.toLowerCase()
    return users.find(
      (user) =>
        user.id === userIdOrUsername ||
        user.username.toLowerCase() === needle ||
        user.fullName.toLowerCase() === needle
    )
  }

  async createUser(input: {
    username: string
    fullName: string
    position?: string
    email?: string
    avatarType?: string
  }): Promise<User> {
    const users = await this.listUsers()
    const username = input.username.trim().toLowerCase()
    const now = new Date().toISOString()

    if (users.some((user) => user.username.toLowerCase() === username)) {
      throw new Error(`User already exists: ${input.username}`)
    }

    const newUser: User = {
      id: `user-${users.length + 1}`,
      username,
      fullName: input.fullName.trim(),
      position: input.position?.trim() || "Team Member",
      email: input.email?.trim() || undefined,
      avatar: "",
      avatarType: input.avatarType || "robot",
      createdAt: now,
      updatedAt: now,
      isActive: true,
    }

    await this.writeCollection("users", [...users, newUser])
    return newUser
  }

  async createProject(input: {
    name: string
    key: string
    description?: string
    type?: ProjectType
    leadUserId?: string
    leadName?: string
  }): Promise<Project> {
    if (this.source.mode === "directory" && this.writeLockMode === "internal") {
      return this.withInternalDataLock((store) => store.createProject(input))
    }

    const [projects, columns, users] = await Promise.all([
      this.listProjects(),
      this.listColumns(),
      this.listUsers(),
    ])

    const projectKey = input.key.trim().toUpperCase()
    if (!/^[A-Z0-9]{2,8}$/.test(projectKey)) {
      throw new Error("Project key must be 2-8 uppercase letters or numbers.")
    }

    if (projects.some((project) => project.key.toLowerCase() === projectKey.toLowerCase())) {
      throw new Error(`Project key already exists: ${projectKey}`)
    }

    const leadUser = input.leadUserId
      ? users.find((user) => user.id === input.leadUserId)
      : undefined
    const now = new Date().toISOString()
    const projectId = randomUUID()

    const newProject: Project = {
      id: projectId,
      name: input.name.trim(),
      key: projectKey,
      description: input.description?.trim() || "",
      createdAt: now,
      updatedAt: now,
      lead: {
        name: leadUser?.fullName || input.leadName?.trim() || "Unassigned",
        avatar: leadUser?.avatar || "",
        avatarType: leadUser?.avatarType || "robot",
        userId: leadUser?.id,
      },
      type: input.type || "simple-todo",
      settings:
        (input.type || "simple-todo") === "simple-todo"
          ? {
              autoArchiveCompleted: true,
              archiveAfterDays: 7,
            }
          : undefined,
    }

    const defaultColumns: Column[] = [
      {
        id: randomUUID(),
        key: `${projectKey}-COL-1`,
        title: "To Do",
        status: "todo",
        order: 0,
        projectId,
      },
      {
        id: randomUUID(),
        key: `${projectKey}-COL-2`,
        title: "In Progress",
        status: "in-progress",
        order: 1,
        projectId,
      },
      {
        id: randomUUID(),
        key: `${projectKey}-COL-3`,
        title: "Done",
        status: "done",
        order: 2,
        projectId,
      },
    ]

    await this.writeCollection("projects", [...projects, newProject])
    await this.writeCollection("columns", [...columns, ...defaultColumns])

    return newProject
  }

  async listProjectUsers(projectIdOrKey?: string): Promise<ProjectUser[]> {
    const projectUsers = await this.readCollection<ProjectUser>("projectUsers")
    if (!projectIdOrKey) {
      return projectUsers
    }

    const project = await this.getProject(projectIdOrKey)
    if (!project) {
      throw new Error(`Project not found: ${projectIdOrKey}`)
    }

    return projectUsers.filter((entry) => entry.projectId === project.id)
  }

  async assignUserToProject(input: {
    projectIdOrKey: string
    userIdOrUsername: string
    role?: ProjectUser["role"]
  }): Promise<ProjectUser> {
    const [project, user, projectUsers] = await Promise.all([
      this.getProject(input.projectIdOrKey),
      this.getUser(input.userIdOrUsername),
      this.readCollection<ProjectUser>("projectUsers"),
    ])

    if (!project) {
      throw new Error(`Project not found: ${input.projectIdOrKey}`)
    }
    if (!user) {
      throw new Error(`User not found: ${input.userIdOrUsername}`)
    }

    const existing = projectUsers.find(
      (entry) => entry.projectId === project.id && entry.userId === user.id
    )
    const role = input.role || existing?.role || "member"
    const now = new Date().toISOString()

    if (existing) {
      const updated = projectUsers.map((entry) =>
        entry.projectId === project.id && entry.userId === user.id ? { ...entry, role } : entry
      )
      await this.writeCollection("projectUsers", updated)
      return { ...existing, role }
    }

    const assignment: ProjectUser = {
      userId: user.id,
      projectId: project.id,
      role,
      joinedAt: now,
    }

    await this.writeCollection("projectUsers", [...projectUsers, assignment])
    return assignment
  }

  async assignTaskToUser(input: { taskIdOrKey: string; userIdOrUsername: string }): Promise<Task> {
    const user = await this.getUser(input.userIdOrUsername)
    if (!user) {
      throw new Error(`User not found: ${input.userIdOrUsername}`)
    }

    return this.updateTask(input.taskIdOrKey, {
      assignee: {
        userId: user.id,
        name: user.fullName,
        avatar: user.avatar || "",
        avatarType: user.avatarType,
      },
    })
  }

  async exportSnapshot(): Promise<Record<string, unknown>> {
    const [
      tasks,
      sprints,
      columns,
      projects,
      users,
      projectUsers,
      labels,
      sprintHistory,
      taskMovementHistory,
      syncTombstones,
      company,
    ] = await Promise.all([
      this.readCollection("tasks"),
      this.readCollection("sprints"),
      this.readCollection("columns"),
      this.readCollection("projects"),
      this.readCollection("users"),
      this.readCollection("projectUsers"),
      this.readCollection("labels"),
      this.readCollection("sprintHistory"),
      this.readCollection("taskMovementHistory"),
      this.readCollection("syncTombstones"),
      this.readScalar("company"),
    ])

    return {
      tasks,
      sprints,
      columns,
      projects,
      users,
      projectUsers,
      labels,
      sprintHistory,
      taskMovementHistory,
      syncTombstones,
      company,
      exportedAt: new Date().toISOString(),
      version: "1.0.0",
      source: "flowtive-mcp",
      dataDir: this.source.path,
      sourceMode: this.source.mode,
    }
  }

  private async readScalar(name: FlowtiveCollection): Promise<unknown | null> {
    if (this.source.mode === "export-file") {
      await this.loadExportCache()
      return this.exportCompany ?? null
    }

    const filePath = this.filePath(name)

    const read = async () => {
      try {
        const raw = await fs.readFile(filePath, "utf8")
        return JSON.parse(raw)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return null
        }
        throw error
      }
    }
    return this.writeLockMode === "external"
      ? read()
      : withFlowtiveDataLock(getDataLockPath(this.source.path), read)
  }

  private filePath(name: FlowtiveCollection): string {
    return path.join(this.source.path, `${name}.json`)
  }

  private async validateTaskLabelIds(labelIds: string[] | undefined): Promise<void> {
    if (!labelIds?.length) return
    const labels = await this.readCollection<Label>("labels")
    const availableIds = new Set(labels.map((label) => label.id))
    const missing = labelIds.find((id) => !availableIds.has(id))
    if (missing !== undefined) {
      throw new Error(`Label not found: ${missing}`)
    }
  }

  private async recordTaskMovement(
    taskId: string,
    sourceStatus: string,
    destinationStatus: string,
    timestamp: string
  ): Promise<void> {
    const history = await this.readCollection<TaskMovementHistoryEntry>("taskMovementHistory")
    const entry: TaskMovementHistoryEntry = {
      taskId,
      sourceStatus,
      destinationStatus,
      timestamp,
    }

    await this.writeCollection(
      "taskMovementHistory",
      [entry, ...history].slice(0, MOVEMENT_HISTORY_LIMIT)
    )
  }

  private async loadExportCache(): Promise<Partial<Record<FlowtiveCollection, unknown[]>>> {
    if (this.exportCache) {
      return this.exportCache
    }

    const raw = await fs.readFile(this.source.path, "utf8")
    const parsed = JSON.parse(raw) as Record<string, unknown>

    this.exportCache = {
      tasks: parseExportCollection<Task>(parsed.tasks),
      sprints: parseExportCollection<Sprint>(parsed.sprints),
      columns: parseExportCollection<Column>(parsed.columns),
      projects: parseExportCollection<Project>(parsed.projects),
      users: parseExportCollection(parsed.users),
      projectUsers: parseExportCollection(parsed.projectUsers),
      sprintHistory: parseExportCollection(parsed.sprintHistory),
      taskMovementHistory: parseExportCollection(parsed.taskMovementHistory),
      labels: parseExportCollection(parsed.labels),
      syncTombstones: parseExportCollection(parsed.syncTombstones),
    }
    this.exportCompany = parseExportScalar(parsed.company)

    return this.exportCache
  }

  private getNextTaskSequenceNumber(tasks: Task[], projectKey: string): number {
    const prefix = `${projectKey}-`
    const numbers = tasks
      .map((task) => task.key)
      .filter((key): key is string => Boolean(key && key.startsWith(prefix)))
      .map((key) => Number.parseInt(key.slice(prefix.length), 10))
      .filter((value) => Number.isFinite(value))

    return numbers.length > 0 ? Math.max(...numbers) + 1 : 1
  }

  private async refreshSprintCounts(sprintId: string): Promise<void> {
    const [tasks, sprints, columns] = await Promise.all([
      this.listTasks(),
      this.listSprints(),
      this.listColumns(),
    ])

    const sprintTasks = tasks.filter((task) => task.sprintId === sprintId)
    const completedTasks = sprintTasks.filter((task) => this.isTaskCompleted(task, columns)).length

    const nextSprints = sprints.map((sprint) =>
      sprint.id === sprintId
        ? {
            ...sprint,
            totalTasks: sprintTasks.length,
            completedTasks,
          }
        : sprint
    )

    await this.writeCollection("sprints", nextSprints)
  }

  private isTaskCompleted(task: Task, columns: Column[]): boolean {
    const scopedColumn = columns.find(
      (column) => column.status === task.status && column.projectId === task.projectId
    )
    const fallbackColumn = scopedColumn || columns.find((column) => column.status === task.status)

    if (fallbackColumn?.isDone === true) return true

    const title = (fallbackColumn?.title || "").toLowerCase()
    const status = (fallbackColumn?.status || task.status || "").toLowerCase()
    const doneKeywords = ["done", "completed", "finished", "closed", "resolved"]
    return doneKeywords.some((keyword) => status.includes(keyword) || title.includes(keyword))
  }
}
