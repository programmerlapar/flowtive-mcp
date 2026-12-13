# Flowtive MCP Server

[![CI](https://github.com/programmerlapar/flowtive-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/programmerlapar/flowtive-mcp/actions/workflows/ci.yml)

Connect AI assistants to your Flowtive projects and tasks with the **Model Context Protocol (MCP)**. This local, stdio-based MCP server reads Flowtive's JSON data and exposes project-management tools for listing, creating, updating, assigning, and organizing work.

Use it with the [Flowtive Windows app](https://apps.microsoft.com/detail/9p7bxjkc2fr4?ocid=webpdpshare) or other supported Flowtive data sources, from MCP clients such as OpenClaw, Claude Desktop, and Cursor.

The server runs locally and accesses Flowtive data files on the same machine. It does not provide a hosted API or sync data to a remote service.

## What you can do

- Browse Flowtive projects, tasks, sprints, users, labels, and board columns.
- Create projects, tasks, users, labels, and board columns.
- Update, move, assign, and label tasks; manage project membership.
- Read task comments and export a local data snapshot.
- Create, list, and restore local backups.
- Use read-only mode or an exported JSON file for safer, non-mutating access.

The server exposes individual MCP tools for these operations, including `flowtive_list_projects`, `flowtive_list_tasks`, `flowtive_create_task`, `flowtive_update_task`, `flowtive_move_task`, and `flowtive_export_snapshot`.

### OpenClaw in action

An actual OpenClaw CLI run moves a task on the isolated example board. The
assistant's response and tool summary are formatted from the CLI's JSON output;
the task and project are fictional.

![OpenClaw moves DEMO-1 to In Progress using Flowtive MCP tools](docs/images/openclaw-demo.png)

## Requirements

- Node.js 20 or later. For a supported release, use Node.js 22 or 24.
- Yarn Classic 1.22.22 for a source checkout.
- The Flowtive desktop app installed and opened at least once, a Flowtive export JSON file, **or demo mode**.
- An MCP-compatible client configured to launch a local stdio server.

### Flowtive for Windows

Install [Flowtive from the Microsoft Store](https://apps.microsoft.com/detail/9p7bxjkc2fr4?ocid=webpdpshare), then open the app so its local data directory is created. On Windows, the server looks for data under:

```text
%APPDATA%\Flowtive\data
```

If your data is in a different location, set `FLOWTIVE_DATA_DIR` to the directory containing the Flowtive JSON data files. The server also supports the default Flowtive data locations on macOS and Linux.

## Try the demo

The demo contains a fictional `DEMO` project, three board columns, a sprint,
and two tasks. No Flowtive installation is needed:

```bash
git clone https://github.com/programmerlapar/flowtive-mcp.git
cd flowtive-mcp
yarn install --frozen-lockfile --ignore-scripts
yarn build
```

The client launches the server, which speaks MCP over stdin/stdout. Use the
client configuration below with
`"args": ["/absolute/path/to/flowtive-mcp/dist/index.js", "--demo"]`, then ask:

> List the DEMO project tasks. Move DEMO-1 to in-progress and show the board.

Each server launch copies the bundled example data to a new temporary directory
(its path is printed to stderr). Changes persist for that server process, but a
restart starts a fresh demo. The temporary directory remains on disk; delete it
when no longer needed. Demo mode overrides the default data-source environment
variables, but it is **not a security sandbox**: explicit `dataDir` and
`exportFile` tool arguments can still access other local files. The
`FLOWTIVE_MCP_READONLY` setting still applies in demo mode.

## Install and build

Clone this repository and build the server:

```bash
git clone https://github.com/programmerlapar/flowtive-mcp.git
cd flowtive-mcp
yarn install --frozen-lockfile --ignore-scripts
yarn build
```

The compiled entry point is `dist/index.js`. Keep the path to that file handy for your MCP client configuration.

### Run with npx

Clients can run the repository directly from GitHub without cloning it
themselves. The first run downloads dependencies and builds the TypeScript
package:

```json
{
  "mcpServers": {
    "flowtive": {
      "command": "npx",
      "args": ["-y", "--package=github:programmerlapar/flowtive-mcp#main", "flowtive-mcp", "--demo"]
    }
  }
}
```

Remove `--demo` to use your Flowtive data. For reproducibility, replace `main`
with a reviewed release tag or commit. GitHub package installation executes the
package's `prepare` build script; only install code you trust.

If npm 11 reports `EALLOWSCRIPTS` while preparing a Git dependency, check
`npm config get allow-scripts`: a user-level script allowlist can be rejected
by npm's nested project install. Review your npm script policy and configuration
before retrying; do not disable it blindly.

The package name is `@flowtive/mcp`, but it is **not published on npm yet**.
After a maintainer publishes it, `npx -y @flowtive/mcp --demo` will be the
shorter alternative. See [RELEASING.md](RELEASING.md).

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

## Board statuses

Before creating or moving a task, call `flowtive_list_columns` with the project
key and use the exact `status` key of one of its columns. Status keys are scoped
to the task's project, case-sensitive, and may differ from column titles. Create,
sprint-create, update, and move reject invalid keys without changing the task.
The error lists valid keys; if a project has no columns, create one first.
Existing tasks with missing projects can still be edited, but cannot be moved
until their data is repaired.

## Data access and safety

Flowtive MCP is a local process: it reads and may modify the Flowtive JSON files available to the account running it. Configure it only in an MCP client you trust. The server does not add a separate authentication layer; operating-system file permissions control access to the data directory.

Write tools can create and change projects, tasks, users, labels, and board columns. Task deletion is permanent. Use `FLOWTIVE_MCP_READONLY=true` to disable writes, backup creation, and restore, or point `FLOWTIVE_EXPORT_FILE` at an export to use read-only snapshot data.

## Development and releases

Run `npm test` to build and execute the Node.js test suite. CI exercises supported
Node versions and inspects the package. The manual release checklist is in
[RELEASING.md](RELEASING.md).

## License

This project is licensed under the MIT License. See [LICENSE](LICENSE).
