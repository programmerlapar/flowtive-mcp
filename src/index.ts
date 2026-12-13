#!/usr/bin/env node
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"
import { resolveLabelReferences } from "./label-refs.js"
import { getDefaultDataDir, isReadOnlyMode } from "./paths.js"
import { FlowtiveStore } from "./store.js"
import {
  createBackup,
  getDataLockPath,
  getDefaultMetadataPaths,
  listBackups,
  restoreBackup,
} from "./backup.js"

const storeOptionsFields = {
  dataDir: z.string().optional(),
  exportFile: z
    .string()
    .optional()
    .describe("Path to a Flowtive export JSON (Chrome / VS Code / Cursor users)"),
}

const storeOptionsSchema = z.object(storeOptionsFields)

const backupSchema = z.object({
  dataDir: z.string().optional(),
  exportFile: z.string().optional(),
  retentionDays: z.number().int().min(1).max(3650).optional(),
})

const restoreBackupSchema = z.object({
  dataDir: z.string().optional(),
  exportFile: z.string().optional(),
  backupPath: z.string().min(1),
})

const getProjectSchema = z.object({
  ...storeOptionsFields,
  projectIdOrKey: z.string().describe("Project UUID or key"),
})

const listTasksSchema = z.object({
  ...storeOptionsFields,
  projectIdOrKey: z.string().optional(),
  sprintId: z.string().optional(),
  status: z.string().optional(),
  assignee: z
    .string()
    .optional()
    .describe("Filter to tasks assigned to a user (user id, username, or full name)"),
  query: z.string().optional().describe("Case-insensitive match on title/description/key"),
  label: z.string().optional().describe("Filter to tasks carrying a label (by label id or name)"),
  limit: z.number().int().min(1).max(200).optional(),
})

const getTaskSchema = z.object({
  ...storeOptionsFields,
  taskIdOrKey: z.string().trim().min(1).max(200),
})

const getTaskCommentSchema = z.object({
  ...storeOptionsFields,
  taskIdOrKey: z.string().trim().min(1).max(200),
  commentId: z.string().trim().min(1).max(200),
})

const taskTypeSchema = z.enum(["bug", "feature", "task"])
const taskPrioritySchema = z.enum(["lowest", "low", "medium", "high", "highest"])
const projectTypeSchema = z.enum(["sprint-based", "simple-todo"])
const projectRoleSchema = z.enum(["lead", "member", "viewer"])
const labelColorSchema = z.enum([
  "red",
  "orange",
  "amber",
  "green",
  "teal",
  "blue",
  "indigo",
  "purple",
  "pink",
  "slate",
])

const createTaskSchema = z.object({
  ...storeOptionsFields,
  projectIdOrKey: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(500),
  description: z.string().max(50_000).optional(),
  status: z.string().trim().min(1).max(200).describe("Exact status key from flowtive_list_columns for this project"),
  type: taskTypeSchema,
  priority: taskPrioritySchema,
  points: z.number().finite().min(0),
  sprintId: z.string().trim().min(1).max(200).optional(),
  assigneeName: z.string().trim().min(1).max(500).optional(),
  assigneeUserIdOrUsername: z.string().trim().min(1).max(200).optional(),
  labels: z
    .array(z.string().trim().min(1).max(200))
    .optional()
    .describe("Label ids or names to attach to the task"),
})

const updateTaskSchema = z.object({
  ...storeOptionsFields,
  taskIdOrKey: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(500).optional(),
  description: z.string().max(50_000).optional(),
  status: z.string().trim().min(1).max(200).optional().describe("Exact status key from the task's project columns"),
  type: taskTypeSchema.optional(),
  priority: taskPrioritySchema.optional(),
  points: z.number().finite().min(0).optional(),
  sprintId: z.string().trim().min(1).max(200).optional(),
  labels: z
    .array(z.string().trim().min(1).max(200))
    .optional()
    .describe("Label ids or names to replace the task's current labels with"),
})

const deleteTaskSchema = z.object({
  ...storeOptionsFields,
  taskIdOrKey: z.string().trim().min(1).max(200),
})

const moveTaskSchema = z.object({
  ...storeOptionsFields,
  taskIdOrKey: z.string(),
  status: z.string().trim().min(1).max(200).describe("Exact status key from the task's project columns"),
})

const createTaskInSprintSchema = z.object({
  ...storeOptionsFields,
  projectIdOrKey: z.string(),
  title: z.string().min(1),
  description: z.string().optional(),
  status: z.string().trim().min(1).max(200).describe("Exact status key from flowtive_list_columns for this project"),
  type: taskTypeSchema,
  priority: taskPrioritySchema,
  points: z.number(),
  assigneeName: z.string().optional(),
  assigneeUserIdOrUsername: z.string().optional(),
  labels: z.array(z.string()).optional().describe("Label ids or names to attach to the task"),
})

const moveTaskToSprintSchema = z.object({
  ...storeOptionsFields,
  taskIdOrKey: z.string(),
  projectIdOrKey: z.string().describe("Project UUID or key to find the active sprint"),
})

const listSprintsSchema = z.object({
  ...storeOptionsFields,
  projectIdOrKey: z.string().optional(),
})

const listColumnsSchema = z.object({
  ...storeOptionsFields,
  projectIdOrKey: z.string().optional(),
})

const listMovementHistorySchema = z.object({
  ...storeOptionsFields,
  limit: z.number().int().min(1).max(50).optional(),
})

const createColumnSchema = z.object({
  ...storeOptionsFields,
  projectIdOrKey: z.string().describe("Project UUID or key to add the column to"),
  title: z.string().min(1).describe("Column display name (e.g. 'Code Review', 'QA')"),
  status: z.string().optional().describe("Status key (auto-generated from title if omitted)"),
  color: z.string().optional().describe("Color identifier for column styling"),
  isDone: z
    .boolean()
    .optional()
    .describe("Mark this column as the board's completion state (one per board)"),
})

const getUserSchema = z.object({
  ...storeOptionsFields,
  userIdOrUsername: z.string(),
})

const createUserSchema = z.object({
  ...storeOptionsFields,
  username: z.string().min(1),
  fullName: z.string().min(1),
  position: z.string().optional(),
  email: z.string().optional(),
  avatarType: z.string().optional(),
})

const createProjectSchema = z.object({
  ...storeOptionsFields,
  name: z.string().min(1),
  key: z.string().min(2).max(8),
  description: z.string().optional(),
  type: projectTypeSchema
    .optional()
    .describe("Project workflow: simple-todo (default) or sprint-based"),
  leadUserIdOrUsername: z.string().optional(),
})

const listProjectUsersSchema = z.object({
  ...storeOptionsFields,
  projectIdOrKey: z.string().optional(),
})

const assignUserToProjectSchema = z.object({
  ...storeOptionsFields,
  projectIdOrKey: z.string(),
  userIdOrUsername: z.string(),
  role: projectRoleSchema.optional(),
})

const assignTaskSchema = z.object({
  ...storeOptionsFields,
  taskIdOrKey: z.string(),
  userIdOrUsername: z.string(),
})

const listLabelsSchema = z.object({
  ...storeOptionsFields,
  projectIdOrKey: z.string().optional().describe("Scope to a project + global labels"),
})

const getLabelSchema = z.object({
  ...storeOptionsFields,
  labelIdOrName: z.string(),
})

const createLabelSchema = z.object({
  ...storeOptionsFields,
  name: z.string().min(1),
  color: labelColorSchema.optional(),
  projectIdOrKey: z.string().optional().describe("Scope label to this project; omit for global"),
})

const deleteLabelSchema = z.object({
  ...storeOptionsFields,
  labelIdOrName: z.string(),
})

const assignTaskLabelsSchema = z.object({
  ...storeOptionsFields,
  taskIdOrKey: z.string(),
  labels: z
    .array(z.string())
    .min(1)
    .describe("Label ids or names to set on the task (replaces existing)"),
})

function createStore(args?: z.infer<typeof storeOptionsSchema>) {
  return new FlowtiveStore(args)
}

function textResult(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  }
}

type ToolResult = ReturnType<typeof textResult>

/**
 * Registers a tool without triggering the MCP SDK's deep generic inference
 * (which can exhaust TypeScript's heap on Zod schemas).
 */
function registerFlowtiveTool<T extends z.ZodTypeAny>(
  server: McpServer,
  name: string,
  description: string,
  inputSchema: T,
  handler: (args: z.infer<T>) => ToolResult | Promise<ToolResult>
) {
  const registerTool = server.registerTool.bind(server) as (
    toolName: string,
    config: { description: string; inputSchema: z.ZodTypeAny },
    cb: (args: z.infer<T>) => ToolResult | Promise<ToolResult>
  ) => void

  registerTool(name, { description, inputSchema }, handler)
}

function createServer(): McpServer {
  const server = new McpServer({
    name: "flowtive-mcp",
    version: "0.1.0",
  })

  registerFlowtiveTool(
    server,
    "flowtive_resolve_data_dir",
    "Resolve the active Flowtive data source (desktop data dir or extension export file).",
    storeOptionsSchema,
    async (args) => {
      const store = createStore(args)
      const source = store.getDataSource()
      return textResult({
        sourceMode: source.mode,
        path: source.path,
        defaultDataDir: getDefaultDataDir(),
        readOnly: isReadOnlyMode() || source.mode === "export-file",
        hint:
          source.mode === "export-file"
            ? "Loaded from export file. Writes are disabled; re-export from Flowtive to refresh."
            : "Loaded from desktop app data directory.",
      })
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_list_projects",
    "List all Flowtive projects from local storage.",
    storeOptionsSchema,
    async (args) => {
      const store = createStore(args)
      return textResult(await store.listProjects())
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_get_project",
    "Get one project by id or project key (e.g. PROJ).",
    getProjectSchema,
    async (args) => {
      const store = createStore(args)
      const project = await store.getProject(args.projectIdOrKey)
      if (!project) {
        throw new Error(`Project not found: ${args.projectIdOrKey}`)
      }
      return textResult(project)
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_list_tasks",
    "List tasks with optional filters.",
    listTasksSchema,
    async (args) => {
      const store = createStore(args)
      let tasks = await store.listTasks()

      if (args.projectIdOrKey) {
        const project = await store.getProject(args.projectIdOrKey)
        if (!project) {
          throw new Error(`Project not found: ${args.projectIdOrKey}`)
        }
        tasks = tasks.filter((task) => task.projectId === project.id)
      }

      if (args.sprintId) {
        tasks = tasks.filter((task) => task.sprintId === args.sprintId)
      }

      if (args.status) {
        const needle = args.status.toLowerCase()
        tasks = tasks.filter((task) => task.status.toLowerCase() === needle)
      }

      if (args.assignee) {
        const user = await store.getUser(args.assignee)
        if (!user) {
          throw new Error(`User not found: ${args.assignee}`)
        }
        const assigneeName = user.fullName.toLowerCase()
        tasks = tasks.filter(
          (task) =>
            task.assignee.userId === user.id || task.assignee.name.toLowerCase() === assigneeName
        )
      }

      if (args.query?.trim()) {
        const needle = args.query.trim().toLowerCase()
        tasks = tasks.filter((task) => {
          return (
            task.title.toLowerCase().includes(needle) ||
            task.description.toLowerCase().includes(needle) ||
            task.key?.toLowerCase().includes(needle)
          )
        })
      }

      if (args.label) {
        const label = await store.getLabel(args.label)
        if (!label) {
          throw new Error(`Label not found: ${args.label}`)
        }
        tasks = tasks.filter((task) => (task.labels ?? []).includes(label.id))
      }

      return textResult({
        count: tasks.length,
        tasks: tasks.slice(0, args.limit ?? 50),
      })
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_get_task",
    "Get one task by id or readable key (e.g. PROJ-12).",
    getTaskSchema,
    async (args) => {
      const store = createStore(args)
      const task = await store.getTask(args.taskIdOrKey)
      if (!task) {
        throw new Error(`Task not found: ${args.taskIdOrKey}`)
      }
      return textResult(task)
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_list_task_comments",
    "List all comments attached to a task.",
    getTaskSchema,
    async (args) => {
      const store = createStore(args)
      const comments = await store.listTaskComments(args.taskIdOrKey)
      return textResult({ count: comments.length, comments })
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_get_task_comment",
    "Get one comment on a task by its comment id.",
    getTaskCommentSchema,
    async (args) => {
      const store = createStore(args)
      const comment = await store.getTaskComment(args.taskIdOrKey, args.commentId)
      if (!comment) {
        throw new Error(`Comment not found: ${args.commentId}`)
      }
      return textResult(comment)
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_create_task",
    "Create a task in a Flowtive project. Requires write mode.",
    createTaskSchema,
    async (args) => {
      const store = createStore(args)
      const project = await store.getProject(args.projectIdOrKey)
      if (!project) {
        throw new Error(`Project not found: ${args.projectIdOrKey}`)
      }

      let assigneeName = args.assigneeName
      let assigneeUserId: string | undefined
      if (args.assigneeUserIdOrUsername) {
        const user = await store.getUser(args.assigneeUserIdOrUsername)
        if (!user) {
          throw new Error(`User not found: ${args.assigneeUserIdOrUsername}`)
        }
        assigneeName = user.fullName
        assigneeUserId = user.id
      }

      const task = await store.createTask({
        projectId: project.id,
        title: args.title,
        description: args.description,
        status: args.status,
        type: args.type,
        priority: args.priority,
        points: args.points,
        sprintId: args.sprintId,
        assigneeName,
        assigneeUserId,
        labels: await resolveLabelReferences(store, args.labels, args.projectIdOrKey),
      })

      return textResult(task)
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_create_task_in_sprint",
    "Create a task and add it to the active sprint of a project. Requires write mode.",
    createTaskInSprintSchema,
    async (args) => {
      const store = createStore(args)
      const project = await store.getProject(args.projectIdOrKey)
      if (!project) {
        throw new Error(`Project not found: ${args.projectIdOrKey}`)
      }
      const sprints = await store.listSprints()
      const activeSprint = sprints.find(
        (sprint) => sprint.projectId === project.id && sprint.status === "active"
      )
      if (!activeSprint) {
        throw new Error(`No active sprint found for project: ${args.projectIdOrKey}`)
      }

      let assigneeName = args.assigneeName
      let assigneeUserId: string | undefined
      if (args.assigneeUserIdOrUsername) {
        const user = await store.getUser(args.assigneeUserIdOrUsername)
        if (!user) {
          throw new Error(`User not found: ${args.assigneeUserIdOrUsername}`)
        }
        assigneeName = user.fullName
        assigneeUserId = user.id
      }

      const task = await store.createTask({
        projectId: project.id,
        title: args.title,
        description: args.description,
        status: args.status,
        type: args.type,
        priority: args.priority,
        points: args.points,
        sprintId: activeSprint.id,
        assigneeName,
        assigneeUserId,
        labels: await resolveLabelReferences(store, args.labels, args.projectIdOrKey),
      })

      return textResult(task)
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_update_task",
    "Update an existing task by id or key. Requires write mode.",
    updateTaskSchema,
    async (args) => {
      const hasPatch =
        args.title !== undefined ||
        args.description !== undefined ||
        args.status !== undefined ||
        args.type !== undefined ||
        args.priority !== undefined ||
        args.points !== undefined ||
        args.sprintId !== undefined ||
        args.labels !== undefined
      if (!hasPatch) {
        throw new Error("Provide at least one task field to update.")
      }

      const store = createStore(args)
      const existingTask = await store.getTask(args.taskIdOrKey)
      if (!existingTask) {
        throw new Error(`Task not found: ${args.taskIdOrKey}`)
      }
      const task = await store.updateTask(args.taskIdOrKey, {
        title: args.title,
        description: args.description,
        status: args.status,
        type: args.type,
        priority: args.priority,
        points: args.points,
        sprintId: args.sprintId,
        labels: await resolveLabelReferences(store, args.labels, existingTask.projectId),
      })
      return textResult(task)
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_delete_task",
    "Permanently delete a task by id or key. Requires write mode.",
    deleteTaskSchema,
    async (args) => {
      const store = createStore(args)
      const task = await store.getTask(args.taskIdOrKey)
      if (!task) {
        throw new Error(`Task not found: ${args.taskIdOrKey}`)
      }
      await store.deleteTask(args.taskIdOrKey)
      return textResult({ deleted: true, task })
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_move_task",
    "Move a task to another status/column. Requires write mode.",
    moveTaskSchema,
    async (args) => {
      const store = createStore(args)
      const task = await store.updateTask(args.taskIdOrKey, { status: args.status })
      return textResult(task)
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_move_task_to_sprint",
    "Move a task to the active sprint of a project. Requires write mode.",
    moveTaskToSprintSchema,
    async (args) => {
      const store = createStore(args)
      const project = await store.getProject(args.projectIdOrKey)
      if (!project) {
        throw new Error(`Project not found: ${args.projectIdOrKey}`)
      }
      const sprints = await store.listSprints()
      const activeSprint = sprints.find(
        (sprint) => sprint.projectId === project.id && sprint.status === "active"
      )
      if (!activeSprint) {
        throw new Error(`No active sprint found for project: ${args.projectIdOrKey}`)
      }
      const task = await store.updateTask(args.taskIdOrKey, { sprintId: activeSprint.id })
      return textResult(task)
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_list_sprints",
    "List sprints, optionally filtered by project.",
    listSprintsSchema,
    async (args) => {
      const store = createStore(args)
      let sprints = await store.listSprints()

      if (args.projectIdOrKey) {
        const project = await store.getProject(args.projectIdOrKey)
        if (!project) {
          throw new Error(`Project not found: ${args.projectIdOrKey}`)
        }
        sprints = sprints.filter((sprint) => sprint.projectId === project.id)
      }

      return textResult(sprints)
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_list_columns",
    "List board columns, optionally filtered by project.",
    listColumnsSchema,
    async (args) => {
      const store = createStore(args)
      let columns = await store.listColumns()

      if (args.projectIdOrKey) {
        const project = await store.getProject(args.projectIdOrKey)
        if (!project) {
          throw new Error(`Project not found: ${args.projectIdOrKey}`)
        }
        columns = columns.filter((column) => column.projectId === project.id)
      }

      return textResult(columns.sort((a, b) => a.order - b.order))
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_create_column",
    "Create a board column in a Flowtive project. Requires write mode.",
    createColumnSchema,
    async (args) => {
      const store = createStore(args)
      return textResult(
        await store.createColumn({
          projectIdOrKey: args.projectIdOrKey,
          title: args.title,
          status: args.status,
          color: args.color,
          isDone: args.isDone,
        })
      )
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_list_movement_history",
    "List the recent task movement history (task moved between columns), newest first. By default returns the last 50 entries.",
    listMovementHistorySchema,
    async (args) => {
      const store = createStore(args)
      const history = await store.listMovementHistory(args.limit ?? 50)
      return textResult({ count: history.length, history })
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_list_users",
    "List Flowtive users (team members / agent identities).",
    storeOptionsSchema,
    async (args) => {
      const store = createStore(args)
      return textResult(await store.listUsers())
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_get_user",
    "Get one user by id, username, or full name.",
    getUserSchema,
    async (args) => {
      const store = createStore(args)
      const user = await store.getUser(args.userIdOrUsername)
      if (!user) {
        throw new Error(`User not found: ${args.userIdOrUsername}`)
      }
      return textResult(user)
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_create_user",
    "Create a Flowtive user for task assignment (e.g. one agent per user).",
    createUserSchema,
    async (args) => {
      const store = createStore(args)
      return textResult(
        await store.createUser({
          username: args.username,
          fullName: args.fullName,
          position: args.position,
          email: args.email,
          avatarType: args.avatarType,
        })
      )
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_create_project",
    "Create a Flowtive project with default board columns; defaults to simple-todo, or use sprint-based.",
    createProjectSchema,
    async (args) => {
      const store = createStore(args)
      const leadUser = args.leadUserIdOrUsername
        ? await store.getUser(args.leadUserIdOrUsername)
        : undefined
      if (args.leadUserIdOrUsername && !leadUser) {
        throw new Error(`User not found: ${args.leadUserIdOrUsername}`)
      }

      return textResult(
        await store.createProject({
          name: args.name,
          key: args.key,
          description: args.description,
          type: args.type,
          leadUserId: leadUser?.id,
          leadName: leadUser?.fullName,
        })
      )
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_list_project_users",
    "List project membership assignments.",
    listProjectUsersSchema,
    async (args) => {
      const store = createStore(args)
      return textResult(await store.listProjectUsers(args.projectIdOrKey))
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_assign_user_to_project",
    "Assign a user to a project with a role.",
    assignUserToProjectSchema,
    async (args) => {
      const store = createStore(args)
      return textResult(
        await store.assignUserToProject({
          projectIdOrKey: args.projectIdOrKey,
          userIdOrUsername: args.userIdOrUsername,
          role: args.role,
        })
      )
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_assign_task",
    "Assign a task to a user by id, username, or full name.",
    assignTaskSchema,
    async (args) => {
      const store = createStore(args)
      return textResult(
        await store.assignTaskToUser({
          taskIdOrKey: args.taskIdOrKey,
          userIdOrUsername: args.userIdOrUsername,
        })
      )
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_list_labels",
    "List labels/tags, optionally scoped to a project (project-scoped + global labels).",
    listLabelsSchema,
    async (args) => {
      const store = createStore(args)
      return textResult(await store.listLabels(args.projectIdOrKey))
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_get_label",
    "Get one label by id or name.",
    getLabelSchema,
    async (args) => {
      const store = createStore(args)
      const label = await store.getLabel(args.labelIdOrName)
      if (!label) {
        throw new Error(`Label not found: ${args.labelIdOrName}`)
      }
      return textResult(label)
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_create_label",
    "Create a label/tag (global, or scoped to a project). Reuses an existing label with the same name/scope.",
    createLabelSchema,
    async (args) => {
      const store = createStore(args)
      return textResult(
        await store.createLabel({
          name: args.name,
          color: args.color,
          projectIdOrKey: args.projectIdOrKey,
        })
      )
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_delete_label",
    "Delete a label/tag and remove it from every task that uses it.",
    deleteLabelSchema,
    async (args) => {
      const store = createStore(args)
      return textResult(await store.deleteLabel(args.labelIdOrName))
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_assign_labels_to_task",
    "Set the labels on a task (replaces existing labels). Pass label ids or names.",
    assignTaskLabelsSchema,
    async (args) => {
      const store = createStore(args)
      return textResult(
        await store.assignLabelsToTask({
          taskIdOrKey: args.taskIdOrKey,
          labelIdsOrNames: args.labels,
        })
      )
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_export_snapshot",
    "Export a full local snapshot (projects, tasks, sprints, columns, labels, users).",
    storeOptionsSchema,
    async (args) => {
      const store = createStore(args)
      return textResult(await store.exportSnapshot())
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_create_backup",
    "Create a verified backup of all Desktop JSON collections and metadata files.",
    backupSchema,
    async (args) => {
      if (isReadOnlyMode()) {
        throw new Error("Flowtive MCP is running in read-only mode (FLOWTIVE_MCP_READONLY=true)")
      }
      const store = createStore(args)
      const source = store.getDataSource()
      if (source.mode === "export-file") {
        throw new Error(
          "Cannot create a filesystem backup from export-file mode. Export from Flowtive first."
        )
      }
      return textResult(
        await createBackup({
          dataDir: source.path,
          metadataPaths: getDefaultMetadataPaths(source.path),
          lockPath: getDataLockPath(source.path),
          retentionDays: args.retentionDays,
        })
      )
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_list_backups",
    "List completed verified Flowtive filesystem backups.",
    storeOptionsSchema,
    async (args) => {
      const store = createStore(args)
      const source = store.getDataSource()
      if (source.mode === "export-file") {
        throw new Error("Cannot list filesystem backups from export-file mode.")
      }
      return textResult(await listBackups({ dataDir: source.path }))
    }
  )

  registerFlowtiveTool(
    server,
    "flowtive_restore_backup",
    "Restore a completed verified Flowtive backup, creating a pre-restore rollback first.",
    restoreBackupSchema,
    async (args) => {
      if (isReadOnlyMode()) {
        throw new Error("Flowtive MCP is running in read-only mode (FLOWTIVE_MCP_READONLY=true)")
      }
      const store = createStore(args)
      const source = store.getDataSource()
      if (source.mode === "export-file") {
        throw new Error(
          "Cannot restore into export-file mode. Use the Flowtive desktop data directory."
        )
      }
      return textResult(
        await restoreBackup({
          dataDir: source.path,
          metadataPaths: getDefaultMetadataPaths(source.path),
          lockPath: getDataLockPath(source.path),
          backupPath: args.backupPath,
        })
      )
    }
  )

  return server
}

async function main() {
  if (process.argv.includes("--demo")) {
    const demoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flowtive-mcp-demo-"))
    const dataDir = path.join(demoRoot, "data")
    const bundledData = fileURLToPath(new URL("../examples/demo-data/", import.meta.url))
    await fs.cp(bundledData, dataDir, { recursive: true, errorOnExist: true, force: false })
    process.env.FLOWTIVE_DATA_DIR = dataDir
    delete process.env.FLOWTIVE_EXPORT_FILE
    console.error(`[flowtive-mcp] Demo data: ${dataDir}`)
  }
  const server = createServer()
  const transport = new StdioServerTransport()
  await server.connect(transport)
}

main().catch((error) => {
  console.error("[flowtive-mcp] fatal:", error)
  process.exit(1)
})
