export type ProjectType = "sprint-based" | "simple-todo"

export interface Task {
  id: string
  key?: string
  title: string
  description: string
  status: string
  type: "bug" | "feature" | "task"
  priority: "lowest" | "low" | "medium" | "high" | "highest"
  points: number
  assignee: {
    userId?: string
    name: string
    avatar: string
    avatarType?: string
  }
  order?: number
  sprintId?: string
  projectId?: string
  /** IDs of labels/tags attached to this task (see Label) */
  labels?: string[]
  comments?: TaskComment[]
  createdAt?: string
  updatedAt?: string
}

export type LabelColor =
  | "red"
  | "orange"
  | "amber"
  | "green"
  | "teal"
  | "blue"
  | "indigo"
  | "purple"
  | "pink"
  | "slate"

export interface Label {
  id: string
  name: string
  color: LabelColor
  /** Optional project scoping. Global (usable everywhere) labels have no projectId. */
  projectId?: string
  createdAt?: string
  updatedAt?: string
}

export interface TaskComment {
  id: string
  author: {
    userId?: string
    name: string
    avatar: string
    avatarType?: string
  }
  content: string
  createdAt: string
  updatedAt?: string
}

export interface Sprint {
  id: string
  name: string
  startDate: string
  endDate: string
  totalTasks: number
  completedTasks: number
  status: "planning" | "active" | "completed" | "closed"
  projectId: string
  goal?: string
  sprintNumber?: number
}

export interface Column {
  id: string
  key?: string
  title: string
  status: string
  order: number
  projectId?: string
  color?: string
  isDone?: boolean
}

export interface Project {
  id: string
  name: string
  key: string
  description: string
  createdAt: string
  updatedAt: string
  lead: {
    name: string
    avatar: string
    avatarType?: string
    userId?: string
  }
  type: ProjectType
  settings?: {
    autoArchiveCompleted?: boolean
    archiveAfterDays?: number
  }
}

export interface User {
  id: string
  username: string
  fullName: string
  position: string
  email?: string
  avatar: string
  avatarType?: string
  createdAt: string
  updatedAt: string
  isActive: boolean
}

export interface ProjectUser {
  userId: string
  projectId: string
  role: "lead" | "member" | "viewer"
  joinedAt: string
}

export interface TaskMovementHistoryEntry {
  taskId: string
  sourceStatus: string
  destinationStatus: string
  timestamp: string
}

export type FlowtiveCollection =
  | "tasks"
  | "sprints"
  | "columns"
  | "projects"
  | "users"
  | "projectUsers"
  | "labels"
  | "company"
  | "sprintHistory"
  | "taskMovementHistory"
  | "syncTombstones"
