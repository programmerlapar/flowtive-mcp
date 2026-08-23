# flowtive-mcp

Stdio MCP server for Flowtive’s local JSON data. Works with OpenClaw, Claude Desktop, Cursor, and other MCP clients.

## Tools

| Tool | Purpose |
|---|---|
| `flowtive_resolve_data_dir` | Resolve data source and read-only state |
| `flowtive_list_projects` / `flowtive_get_project` | Read projects |
| `flowtive_list_tasks` / `flowtive_get_task` | Read tasks |
| `flowtive_create_task` / `flowtive_update_task` / `flowtive_delete_task` | Create, edit, or permanently delete tasks |
| `flowtive_list_task_comments` / `flowtive_get_task_comment` | List or read comments on a task |
| `flowtive_move_task` | Change task column/status |
| `flowtive_list_columns` / `flowtive_create_column` | Read or add board columns |
| `flowtive_list_sprints` | Read sprints |
| `flowtive_list_users` / `flowtive_create_user` | Read or add users |
| `flowtive_create_project` | Create a project and default columns |
| `flowtive_list_project_users` / `flowtive_assign_user_to_project` | Manage membership |
| `flowtive_assign_task` | Assign a task |
| `flowtive_list_labels` / `flowtive_get_label` | Read labels/tags |
| `flowtive_create_label` / `flowtive_delete_label` | Create or delete labels |
| `flowtive_assign_labels_to_task` | Set a task's labels |
| `flowtive_export_snapshot` | Export all local data |

`flowtive_create_project` accepts `type: "simple-todo"` or `"sprint-based"`; the default is `simple-todo`. New projects start with To Do, In Progress, and Done columns. `flowtive_create_column` generates a unique status when `status` is omitted.

`flowtive_update_task` accepts any non-empty subset of `title`, `description`, `status`, `type`, `priority`, `points`, and `sprintId`; omitted fields are not changed. `flowtive_delete_task` is permanent and is disabled in read-only or export-file mode, like every MCP write. The description may be used to update the `=== AOKIJI LEASE ===` block stored in a task's description.

Labels/tags follow the same scoping rules as the app: `flowtive_list_labels` returns global labels plus project-scoped labels when `projectIdOrKey` is given; `flowtive_create_label` reuses an existing label with the same name/scope. `flowtive_create_task` and `flowtive_update_task` accept a `labels` array of label ids or names that are resolved before being stored on the task.

## Build

```bash
cd flowtive-mcp
yarn install
yarn build
```

If the repository root is treated as a Yarn workspace, run the package compiler directly or use the package’s own Yarn version.

## Data source

Desktop users read/write the default Flowtive data directory. Override it with:

- `FLOWTIVE_DATA_DIR=/path/to/data`
- `FLOWTIVE_EXPORT_FILE=/path/to/export.json` for extension exports
- `FLOWTIVE_MCP_READONLY=true` to block writes

Export-file mode is always read-only and must be re-exported to refresh data.

## OpenClaw

Configure the built server, then reload it:

```json5
{
  mcp: {
    servers: {
      flowtive: {
        command: "node",
        args: ["/path/to/flowtive-mcp/dist/index.js"]
      }
    }
  }
}
```

```bash
openclaw mcp reload
openclaw mcp probe flowtive
```

OpenClaw recognizes the MCP tools after reload. The companion skills are separate; install them from [openclaw-skills](../openclaw-skills/README.md).
