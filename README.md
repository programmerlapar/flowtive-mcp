# Flowtive MCP Server

Connect AI assistants to your Flowtive projects and tasks with the **Model Context Protocol (MCP)**. This local, stdio-based MCP server reads Flowtive's JSON data and exposes project-management tools for listing, creating, updating, assigning, and organizing work.

Use it with the [Flowtive Windows app](https://apps.microsoft.com/detail/9p7bxjkc2fr4?ocid=webpdpshare) or other supported Flowtive data sources, from MCP clients such as OpenClaw, Claude Desktop, and Cursor.

> **Status:** This repository is currently private; a public release is planned. The server runs locally and accesses Flowtive data files on the same machine. It does not provide a hosted API or sync data to a remote service.

## What you can do

- Browse Flowtive projects, tasks, sprints, users, labels, and board columns.
- Create projects, tasks, users, labels, and board columns.
- Update, move, assign, and label tasks; manage project membership.
- Read task comments and export a local data snapshot.
- Create, list, and restore local backups.
- Use read-only mode or an exported JSON file for safer, non-mutating access.

The server exposes individual MCP tools for these operations, including `flowtive_list_projects`, `flowtive_list_tasks`, `flowtive_create_task`, `flowtive_update_task`, `flowtive_move_task`, and `flowtive_export_snapshot`.

## Requirements

- Node.js 18 or later.
- Yarn Classic 1.22.22.
- The Flowtive desktop app installed and opened at least once, or a Flowtive export JSON file.
- An MCP-compatible client configured to launch a local stdio server.

### Flowtive for Windows

Install [Flowtive from the Microsoft Store](https://apps.microsoft.com/detail/9p7bxjkc2fr4?ocid=webpdpshare), then open the app so its local data directory is created. On Windows, the server looks for data under:

```text
%APPDATA%\Flowtive\data
```

If your data is in a different location, set `FLOWTIVE_DATA_DIR` to the directory containing the Flowtive JSON data files. The server also supports the default Flowtive data locations on macOS and Linux.

## Install and build

Clone this repository and build the server:

```bash
git clone https://github.com/programmerlapar/flowtive-mcp.git
cd flowtive-mcp
yarn install --frozen-lockfile
yarn build
```

The compiled entry point is `dist/index.js`. Keep the path to that file handy for your MCP client configuration.

## Configure an MCP client

Add a local stdio server entry to the MCP client's configuration. Replace `/absolute/path/to/flowtive-mcp` with the path where you cloned this repository.

```json
{
  "mcpServers": {
    "flowtive": {
      "command": "node",
      "args": ["/absolute/path/to/flowtive-mcp/dist/index.js"]
    }
  }
}
```

On Windows, use an absolute path such as `C:\\Users\\you\\tools\\flowtive-mcp\\dist\\index.js` in the `args` array. MCP client configuration locations vary; follow your client's instructions for adding a local stdio server.

### OpenClaw

For OpenClaw, configure the server under `mcp.servers`:

```json5
{
  mcp: {
    servers: {
      flowtive: {
        command: "node",
        args: ["/absolute/path/to/flowtive-mcp/dist/index.js"]
      }
    }
  }
}
```

Then reload and check the connection:

```bash
openclaw mcp reload
openclaw mcp probe flowtive
```

## Data sources and environment variables

By default, Flowtive MCP uses the local Flowtive desktop data directory. You can override the data source with:

| Variable | Purpose |
|---|---|
| `FLOWTIVE_DATA_DIR` | Use a specific Flowtive data directory. |
| `FLOWTIVE_EXPORT_FILE` | Read a Flowtive export JSON file. Export-file mode is always read-only. |
| `FLOWTIVE_MCP_READONLY=true` | Disable write operations when using a data directory. The value `1` also enables read-only mode. |

Example for PowerShell:

```powershell
$env:FLOWTIVE_DATA_DIR = "$env:APPDATA\Flowtive\data"
$env:FLOWTIVE_MCP_READONLY = "true"
node .\dist\index.js
```

Example for macOS/Linux shells:

```bash
FLOWTIVE_MCP_READONLY=true node ./dist/index.js
```

When using an export file, re-export from Flowtive to refresh the server's view of the data. Writes are not available in export-file mode.

## Data access and safety

Flowtive MCP is a local process: it reads and may modify the Flowtive JSON files available to the account running it. Configure it only in an MCP client you trust. The server does not add a separate authentication layer; operating-system file permissions control access to the data directory.

Write tools can create and change projects, tasks, users, labels, and board columns. Task deletion is permanent. Use `FLOWTIVE_MCP_READONLY=true` to disable writes, or point `FLOWTIVE_EXPORT_FILE` at an export to use read-only snapshot data.

## License

This project is licensed under the MIT License. See [LICENSE](LICENSE).
