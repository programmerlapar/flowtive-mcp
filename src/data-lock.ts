import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import path from "node:path"

// Keep this path and owner format compatible with Cycles' external writer lock.
const DATA_LOCK_NAME = ".cycles-flowtive.lock"
const LOCK_TIMEOUT_MS = 120_000
const LOCK_RETRY_MS = 50

export function getDataLockPath(dataDir: string): string {
  return path.join(dataDir, DATA_LOCK_NAME)
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function isStale(lockPath: string): Promise<boolean> {
  const ownerPath = path.join(lockPath, "owner")
  let details
  try {
    details = await stat(ownerPath)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
  }
  if (Date.now() - details.mtimeMs < LOCK_TIMEOUT_MS) return false

  try {
    const owner = JSON.parse(await readFile(ownerPath, "utf8")) as { pid?: number }
    if (typeof owner.pid === "number") process.kill(owner.pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "EPERM"
  }
}

export async function withFlowtiveDataLock<T>(
  lockPath: string,
  operation: () => Promise<T>
): Promise<T> {
  const ownerPath = path.join(lockPath, "owner.json")
  const token = randomUUID()
  const startedAt = Date.now()

  await mkdir(path.dirname(lockPath), { recursive: true })
  while (true) {
    try {
      await mkdir(lockPath)
      try {
        await writeFile(
          ownerPath,
          JSON.stringify({ pid: process.pid, token, acquiredAt: new Date().toISOString() }),
          { encoding: "utf8", mode: 0o600 }
        )
      } catch (error) {
        await rm(lockPath, { recursive: true, force: true })
        throw error
      }
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      if (await isStale(lockPath)) {
        const quarantinePath = `${lockPath}.stale-${process.pid}-${Date.now()}`
        try {
          await rename(lockPath, quarantinePath)
          await rm(quarantinePath, { recursive: true, force: true })
        } catch (cleanupError) {
          if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") throw cleanupError
        }
        continue
      }
      if (Date.now() - startedAt >= LOCK_TIMEOUT_MS) {
        throw new Error(`Flowtive data lock unavailable: ${lockPath}`)
      }
      await sleep(LOCK_RETRY_MS)
    }
  }

  const refresh = () =>
    writeFile(
      ownerPath,
      JSON.stringify({ pid: process.pid, token, acquiredAt: new Date().toISOString() }),
      "utf8"
    ).catch(() => undefined)
  const heartbeat = setInterval(refresh, Math.max(1000, Math.floor(LOCK_TIMEOUT_MS / 3)))

  try {
    return await operation()
  } finally {
    clearInterval(heartbeat)
    try {
      const owner = JSON.parse(await readFile(ownerPath, "utf8")) as { token?: string }
      if (owner.token === token) await rm(lockPath, { recursive: true, force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
}
