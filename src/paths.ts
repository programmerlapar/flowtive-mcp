import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const PRODUCT_NAME = "Flowtive"

export type FlowtiveDataSource =
  | { mode: "directory"; path: string }
  | { mode: "export-file"; path: string }

function countPopulatedDataFiles(dir: string): number {
  try {
    let count = 0
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue
      const raw = fs.readFileSync(path.join(dir, name), "utf8")
      if (raw.length > 4) count++
    }
    return count
  } catch {
    return 0
  }
}

function findCaseInsensitivePath(candidate: string): string {
  const sep = path.sep
  const parts = candidate.split(sep).filter(Boolean)
  let resolved = candidate.startsWith(sep) ? sep : ""

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!

    try {
      const entries = fs.readdirSync(resolved)
      const matches = entries.filter(
        (entry) => entry.toLowerCase() === part.toLowerCase()
      )

      if (matches.length === 0) return candidate

      if (matches.length === 1) {
        resolved = path.join(resolved, matches[0]!)
        continue
      }

      const remaining = parts.slice(i + 1)
      let best = matches[0]!
      let bestScore = -1

      for (const m of matches) {
        const trial = path.join(resolved, m, ...remaining)
        if (!fs.existsSync(trial)) continue
        const score = countPopulatedDataFiles(trial)
        if (score > bestScore) {
          bestScore = score
          best = m
        }
      }

      resolved = path.join(resolved, best)
    } catch {
      return candidate
    }
  }

  return resolved
}

export function getDefaultDataDir(): string {
  const home = os.homedir()
  let dir: string

  if (process.platform === "darwin") {
    dir = path.join(home, "Library", "Application Support", PRODUCT_NAME, "data")
  } else if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming")
    dir = path.join(appData, PRODUCT_NAME, "data")
  } else {
    dir = path.join(home, ".config", PRODUCT_NAME, "data")
  }

  return findCaseInsensitivePath(dir)
}

export function resolveDataSource(options?: {
  dataDir?: string
  exportFile?: string
}): FlowtiveDataSource {
  const exportFile =
    options?.exportFile?.trim() || process.env.FLOWTIVE_EXPORT_FILE?.trim()

  if (exportFile) {
    if (!fs.existsSync(exportFile)) {
      throw new Error(
        `Flowtive export file not found: ${exportFile}. Export from Flowtive first, then set FLOWTIVE_EXPORT_FILE.`
      )
    }
    return { mode: "export-file", path: exportFile }
  }

  const candidate =
    options?.dataDir?.trim() || process.env.FLOWTIVE_DATA_DIR?.trim() || getDefaultDataDir()

  const resolved = findCaseInsensitivePath(candidate)

  if (!fs.existsSync(resolved)) {
    throw new Error(
      `Flowtive data directory not found: ${candidate}. Desktop app users: install/open Flowtive Mac app. Extension users: export JSON and set FLOWTIVE_EXPORT_FILE instead.`
    )
  }

  return { mode: "directory", path: resolved }
}

/** @deprecated Use resolveDataSource */
export function resolveDataDir(explicitPath?: string): string {
  return resolveDataSource({ dataDir: explicitPath }).path
}

export function isReadOnlyMode(): boolean {
  return (
    process.env.FLOWTIVE_MCP_READONLY === "1" ||
    process.env.FLOWTIVE_MCP_READONLY === "true"
  )
}

export function isExportFileReadOnly(source: FlowtiveDataSource): boolean {
  return source.mode === "export-file"
}
