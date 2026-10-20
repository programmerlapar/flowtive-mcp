import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"

export const BACKUP_ROOT_NAME = ".flowtive-backups"
export const COMPLETE_MARKER_NAME = ".complete"
export const BACKUP_SETTINGS_FILE = "backup-settings.json"
export const DATA_LOCK_NAME = ".flowtive-data.lock"

export type BackupSchedule = "daily" | "nightly"

export interface BackupSettings {
  enabled: boolean
  schedule: BackupSchedule
  hour: number
  minute: number
  retentionDays: number
}

export const DEFAULT_BACKUP_SETTINGS: BackupSettings = {
  enabled: true,
  schedule: "nightly",
  hour: 2,
  minute: 0,
  retentionDays: 30,
}

export interface BackupManifestFile {
  relativePath: string
  sourcePath: string
  size: number
  sha256: string
}

export interface BackupManifest {
  version: 1
  snapshotTimestampUtc: string
  sourcePath: string
  files: BackupManifestFile[]
}

export interface BackupResult {
  path: string
  manifest: BackupManifest
}

export type BackupFileSystem = Pick<
  typeof fs,
  "copyFile" | "mkdir" | "readFile" | "readdir" | "rename" | "rm" | "stat" | "writeFile"
>

export interface BackupOptions {
  dataDir: string
  metadataPaths?: string[]
  backupRoot?: string
  lockPath?: string
  retentionDays?: number
  now?: () => Date
  fs?: BackupFileSystem
  copyFile?: (source: string, destination: string) => Promise<void>
  prune?: boolean
}

export interface RestoreOptions extends Omit<BackupOptions, "copyFile"> {
  backupPath: string
}

const DEFAULT_LOCK_TIMEOUT_MS = 30_000
const LOCK_RETRY_MS = 50

function getIo(options: { fs?: BackupFileSystem }): BackupFileSystem {
  return options.fs || fs
}

export function getBackupRoot(dataDir: string): string {
  return path.join(dataDir, BACKUP_ROOT_NAME)
}

export function getDataLockPath(dataDir: string): string {
  return path.join(path.dirname(dataDir), DATA_LOCK_NAME)
}

export function getDefaultMetadataPaths(dataDir: string): string[] {
  const userDataPath = path.dirname(dataDir)
  return [
    path.join(userDataPath, "lan-sync-settings.json"),
    path.join(userDataPath, BACKUP_SETTINGS_FILE),
  ]
}

export function normalizeBackupSettings(
  input: Partial<BackupSettings> | null | undefined
): BackupSettings {
  const candidate = input || {}
  const schedule =
    candidate.schedule === "daily" || candidate.schedule === "nightly"
      ? candidate.schedule
      : DEFAULT_BACKUP_SETTINGS.schedule
  const hourCandidate = candidate.hour
  const hour =
    typeof hourCandidate === "number" &&
    Number.isInteger(hourCandidate) &&
    hourCandidate >= 0 &&
    hourCandidate <= 23
      ? hourCandidate
      : DEFAULT_BACKUP_SETTINGS.hour
  const minuteCandidate = candidate.minute
  const minute =
    typeof minuteCandidate === "number" &&
    Number.isInteger(minuteCandidate) &&
    minuteCandidate >= 0 &&
    minuteCandidate <= 59
      ? minuteCandidate
      : DEFAULT_BACKUP_SETTINGS.minute
  const retentionCandidate = candidate.retentionDays
  const retentionDays =
    typeof retentionCandidate === "number" &&
    Number.isInteger(retentionCandidate) &&
    retentionCandidate >= 1 &&
    retentionCandidate <= 3650
      ? retentionCandidate
      : DEFAULT_BACKUP_SETTINGS.retentionDays

  return {
    enabled: candidate.enabled !== false,
    schedule,
    hour,
    minute,
    retentionDays,
  }
}

export function getNextBackupTime(now: Date, settings: BackupSettings): Date {
  const next = new Date(now.getTime())
  next.setHours(settings.hour, settings.minute, 0, 0)
  if (next.getTime() <= now.getTime()) {
    next.setDate(next.getDate() + 1)
  }
  return next
}

export class BackupScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null
  private settings: BackupSettings
  private generation = 0

  constructor(
    private readonly options: {
      settings: BackupSettings
      runBackup: () => Promise<void>
      now?: () => Date
      setTimeout?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>
      clearTimeout?: (timer: ReturnType<typeof setTimeout>) => void
    }
  ) {
    this.settings = normalizeBackupSettings(options.settings)
  }

  start(): void {
    this.stop()
    if (this.settings.enabled) {
      this.scheduleNext()
    }
  }

  stop(): void {
    this.generation += 1
    if (this.timer !== null) {
      ;(this.options.clearTimeout || clearTimeout)(this.timer)
      this.timer = null
    }
  }

  update(settings: BackupSettings): void {
    this.settings = normalizeBackupSettings(settings)
    this.start()
  }

  private scheduleNext(): void {
    const generation = this.generation
    const now = (this.options.now || (() => new Date()))()
    const next = getNextBackupTime(now, this.settings)
    const delay = Math.max(0, next.getTime() - now.getTime())
    const schedule = this.options.setTimeout || setTimeout
    this.timer = schedule(() => {
      this.timer = null
      void this.options
        .runBackup()
        .catch((error) => {
          console.error("[flowtive] scheduled backup failed:", error)
        })
        .finally(() => {
          if (this.settings.enabled && generation === this.generation) {
            this.scheduleNext()
          }
        })
    }, delay)
  }
}

export async function withFlowtiveDataLock<T>(
  lockPath: string,
  callback: () => Promise<T>,
  options: { timeoutMs?: number; retryMs?: number; fs?: BackupFileSystem } = {}
): Promise<T> {
  const io = getIo(options)
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  const retryMs = options.retryMs ?? LOCK_RETRY_MS
  const startedAt = Date.now()
  const ownerPath = path.join(lockPath, "owner.json")
  const token = randomUUID()

  await io.mkdir(path.dirname(lockPath), { recursive: true })

  while (true) {
    try {
      await io.mkdir(lockPath)
      await io.writeFile(
        ownerPath,
        JSON.stringify({ pid: process.pid, token, acquiredAt: new Date().toISOString() }),
        "utf8"
      )
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error
      }

      try {
        const lockStats = await io.stat(ownerPath).catch(() => io.stat(lockPath))
        if (Date.now() - lockStats.mtimeMs > timeoutMs) {
          await io.rm(lockPath, { recursive: true, force: true })
          continue
        }
      } catch {
        continue
      }

      if (Date.now() - startedAt >= timeoutMs) {
        throw new Error(`Flowtive data lock unavailable: ${lockPath}`)
      }
      await new Promise((resolve) => setTimeout(resolve, retryMs))
    }
  }

  const refreshLock = () =>
    io
      .writeFile(
        ownerPath,
        JSON.stringify({ pid: process.pid, token, acquiredAt: new Date().toISOString() }),
        "utf8"
      )
      .catch(() => undefined)
  const heartbeat = setInterval(refreshLock, Math.max(1000, Math.floor(timeoutMs / 3)))

  try {
    return await callback()
  } finally {
    clearInterval(heartbeat)
    try {
      const owner = JSON.parse(await io.readFile(ownerPath, "utf8")) as { token?: string }
      if (owner.token === token) {
        await io.rm(lockPath, { recursive: true, force: true })
      }
    } catch {
      // Another owner may have replaced or already removed this lock.
    }
  }
}

async function collectJsonFiles(io: BackupFileSystem, directory: string): Promise<string[]> {
  const files: string[] = []
  let entries
  try {
    entries = await io.readdir(directory, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return files
    throw error
  }

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue
    const entryPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await collectJsonFiles(io, entryPath)))
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      files.push(entryPath)
    }
  }

  return files.sort((a, b) => a.localeCompare(b))
}

async function getSourceFiles(
  io: BackupFileSystem,
  options: BackupOptions
): Promise<Array<{ sourcePath: string; relativePath: string }>> {
  const sourceFiles = (await collectJsonFiles(io, options.dataDir)).map((sourcePath) => ({
    sourcePath,
    relativePath: path.posix.join(
      "data",
      path.relative(options.dataDir, sourcePath).split(path.sep).join("/")
    ),
  }))
  const seen = new Set(sourceFiles.map((file) => path.resolve(file.sourcePath)))

  for (const metadataPath of options.metadataPaths || []) {
    const resolved = path.resolve(metadataPath)
    if (seen.has(resolved) || !resolved.endsWith(".json")) continue
    try {
      const stats = await io.stat(resolved)
      if (stats.isFile()) {
        sourceFiles.push({
          sourcePath: resolved,
          relativePath: path.posix.join("metadata", path.basename(resolved)),
        })
        seen.add(resolved)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }

  return sourceFiles.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
}

function hashBytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function parseJson(bytes: Buffer, sourcePath: string): void {
  try {
    JSON.parse(bytes.toString("utf8"))
  } catch (error) {
    throw new Error(
      `Invalid JSON in ${sourcePath}: ${error instanceof Error ? error.message : "parse failed"}`
    )
  }
}

async function writeAtomically(
  io: BackupFileSystem,
  destination: string,
  bytes: Buffer
): Promise<void> {
  const temporaryPath = `${destination}.${process.pid}.${randomUUID()}.tmp`
  await io.writeFile(temporaryPath, bytes)
  try {
    await io.rename(temporaryPath, destination)
  } catch (error) {
    await io.rm(temporaryPath, { force: true })
    throw error
  }
}

async function createBackupUnlocked(options: BackupOptions): Promise<BackupResult> {
  const io = getIo(options)
  const now = (options.now || (() => new Date()))()
  const snapshotTimestampUtc = now.toISOString()
  const backupRoot = options.backupRoot || getBackupRoot(options.dataDir)
  const tempPath = path.join(backupRoot, `.in-progress-${process.pid}-${randomUUID()}`)
  const backupName = snapshotTimestampUtc.replace(/[:.]/g, "-") + `-${randomUUID()}`
  const finalPath = path.join(backupRoot, backupName)

  await io.mkdir(options.dataDir, { recursive: true })
  await io.mkdir(backupRoot, { recursive: true })
  await io.mkdir(tempPath, { recursive: true })

  try {
    const files = await getSourceFiles(io, options)
    const manifestFiles: BackupManifestFile[] = []

    for (const file of files) {
      const sourceBytes = Buffer.from(await io.readFile(file.sourcePath))
      parseJson(sourceBytes, file.sourcePath)
      const destination = path.join(tempPath, ...file.relativePath.split("/"))
      await io.mkdir(path.dirname(destination), { recursive: true })
      await (options.copyFile || (async (source, target) => io.copyFile(source, target)))(
        file.sourcePath,
        destination
      )
      const copiedBytes = Buffer.from(await io.readFile(destination))
      if (!copiedBytes.equals(sourceBytes)) {
        throw new Error(`Backup verification failed: copied bytes differ for ${file.sourcePath}`)
      }
      const sourceAfterCopy = Buffer.from(await io.readFile(file.sourcePath))
      if (!sourceAfterCopy.equals(sourceBytes)) {
        throw new Error(
          `Backup verification failed: source changed during backup: ${file.sourcePath}`
        )
      }
      manifestFiles.push({
        relativePath: file.relativePath,
        sourcePath: file.sourcePath,
        size: copiedBytes.length,
        sha256: hashBytes(copiedBytes),
      })
    }

    const manifest: BackupManifest = {
      version: 1,
      snapshotTimestampUtc,
      sourcePath: path.resolve(options.dataDir),
      files: manifestFiles,
    }
    await writeAtomically(
      io,
      path.join(tempPath, "manifest.json"),
      Buffer.from(JSON.stringify(manifest, null, 2))
    )
    await io.rename(tempPath, finalPath)
    await writeAtomically(io, path.join(finalPath, COMPLETE_MARKER_NAME), Buffer.from("complete\n"))
    if (options.prune !== false) {
      await pruneBackupsUnlocked({ ...options, backupRoot, retentionDays: options.retentionDays })
    }
    return { path: finalPath, manifest }
  } catch (error) {
    await io.rm(tempPath, { recursive: true, force: true })
    await io.rm(finalPath, { recursive: true, force: true })
    throw error
  }
}

export async function createBackup(options: BackupOptions): Promise<BackupResult> {
  return withFlowtiveDataLock(
    options.lockPath || getDataLockPath(options.dataDir),
    () => createBackupUnlocked(options),
    {
      fs: options.fs,
    }
  )
}

function isWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate))
  return (
    relative !== "" &&
    !relative.startsWith(`..${path.sep}`) &&
    relative !== ".." &&
    !path.isAbsolute(relative)
  )
}

async function readVerifiedManifest(
  io: BackupFileSystem,
  backupPath: string
): Promise<BackupManifest> {
  try {
    await io.readFile(path.join(backupPath, COMPLETE_MARKER_NAME), "utf8")
    const manifest = JSON.parse(
      await io.readFile(path.join(backupPath, "manifest.json"), "utf8")
    ) as BackupManifest
    if (
      manifest.version !== 1 ||
      typeof manifest.snapshotTimestampUtc !== "string" ||
      !Array.isArray(manifest.files)
    ) {
      throw new Error("invalid manifest")
    }

    for (const file of manifest.files) {
      if (
        !file ||
        typeof file.relativePath !== "string" ||
        path.posix.normalize(file.relativePath) !== file.relativePath ||
        (!file.relativePath.startsWith("data/") && !file.relativePath.startsWith("metadata/")) ||
        typeof file.sourcePath !== "string" ||
        typeof file.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(file.sha256) ||
        typeof file.size !== "number"
      ) {
        throw new Error("invalid file entry")
      }
      const bytes = Buffer.from(
        await io.readFile(path.join(backupPath, ...file.relativePath.split("/")))
      )
      parseJson(bytes, file.relativePath)
      if (bytes.length !== file.size || hashBytes(bytes) !== file.sha256) {
        throw new Error(`hash mismatch for ${file.relativePath}`)
      }
    }
    return manifest
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Backup verification failed"))
      throw error
    throw new Error(
      `Backup verification failed: ${error instanceof Error ? error.message : "invalid snapshot"}`
    )
  }
}

async function listBackupsUnlocked(
  io: BackupFileSystem,
  backupRoot: string
): Promise<BackupResult[]> {
  let entries
  try {
    entries = await io.readdir(backupRoot, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }

  const backups: BackupResult[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue
    const snapshotPath = path.join(backupRoot, entry.name)
    try {
      const manifest = await readVerifiedManifest(io, snapshotPath)
      backups.push({ path: snapshotPath, manifest })
    } catch {
      // Incomplete or corrupt snapshots are never presented as restorable backups.
    }
  }
  return backups.sort((a, b) =>
    b.manifest.snapshotTimestampUtc.localeCompare(a.manifest.snapshotTimestampUtc)
  )
}

export async function listBackups(
  options: Pick<BackupOptions, "dataDir" | "backupRoot" | "fs">
): Promise<BackupResult[]> {
  const io = getIo(options)
  return listBackupsUnlocked(io, options.backupRoot || getBackupRoot(options.dataDir))
}

async function pruneBackupsUnlocked(options: BackupOptions): Promise<void> {
  const io = getIo(options)
  const backupRoot = options.backupRoot || getBackupRoot(options.dataDir)
  const retentionDays = normalizeBackupSettings({
    retentionDays: options.retentionDays,
  }).retentionDays
  const cutoff =
    (options.now || (() => new Date()))().getTime() - retentionDays * 24 * 60 * 60 * 1000
  let entries
  try {
    entries = await io.readdir(backupRoot, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const snapshotPath = path.join(backupRoot, entry.name)
    if (entry.name.startsWith(".in-progress-")) {
      await io.rm(snapshotPath, { recursive: true, force: true })
      continue
    }
    try {
      const manifest = await readVerifiedManifest(io, snapshotPath)
      if (new Date(manifest.snapshotTimestampUtc).getTime() < cutoff) {
        await io.rm(snapshotPath, { recursive: true, force: true })
      }
    } catch {
      await io.rm(snapshotPath, { recursive: true, force: true })
    }
  }
}

export async function pruneBackups(options: BackupOptions): Promise<void> {
  await withFlowtiveDataLock(
    options.lockPath || getDataLockPath(options.dataDir),
    () => pruneBackupsUnlocked(options),
    {
      fs: options.fs,
    }
  )
}

export async function restoreBackup(options: RestoreOptions): Promise<{ rollback: BackupResult }> {
  const io = getIo(options)
  return withFlowtiveDataLock(
    options.lockPath || getDataLockPath(options.dataDir),
    async () => {
      const backupRoot = options.backupRoot || getBackupRoot(options.dataDir)
      if (
        !isWithin(backupRoot, options.backupPath) ||
        path.dirname(path.resolve(options.backupPath)) !== path.resolve(backupRoot)
      ) {
        throw new Error("Backup path must be a direct child of the Flowtive backup directory")
      }

      const manifest = await readVerifiedManifest(io, options.backupPath)
      const rollback = await createBackupUnlocked({
        ...options,
        backupRoot,
        now: options.now,
        prune: false,
      })
      const currentFiles = await getSourceFiles(io, options)
      const manifestSources = new Set(manifest.files.map((file) => path.resolve(file.sourcePath)))

      try {
        for (const current of currentFiles) {
          if (!manifestSources.has(path.resolve(current.sourcePath))) {
            await io.rm(current.sourcePath, { force: true })
          }
        }

        for (const file of manifest.files) {
          const destination = path.resolve(file.sourcePath)
          const allowedDataPath = path.resolve(options.dataDir) + path.sep
          const allowedMetadata = (options.metadataPaths || []).map((metadataPath) =>
            path.resolve(metadataPath)
          )
          if (!destination.startsWith(allowedDataPath) && !allowedMetadata.includes(destination)) {
            throw new Error(
              `Backup verification failed: restore target is outside the configured data paths: ${destination}`
            )
          }
          const bytes = Buffer.from(
            await io.readFile(path.join(options.backupPath, ...file.relativePath.split("/")))
          )
          await io.mkdir(path.dirname(destination), { recursive: true })
          await writeAtomically(io, destination, bytes)
        }
      } catch (error) {
        try {
          await restoreBackupFiles(io, rollback, options)
        } catch (rollbackError) {
          throw new Error(
            `Restore failed: ${error instanceof Error ? error.message : "unknown error"}; rollback failed: ${rollbackError instanceof Error ? rollbackError.message : "unknown error"}`
          )
        }
        throw error
      }

      return { rollback }
    },
    { fs: options.fs }
  )
}

async function restoreBackupFiles(
  io: BackupFileSystem,
  backup: BackupResult,
  options: RestoreOptions
): Promise<void> {
  const currentFiles = await getSourceFiles(io, options)
  const manifestSources = new Set(
    backup.manifest.files.map((file) => path.resolve(file.sourcePath))
  )
  for (const current of currentFiles) {
    if (!manifestSources.has(path.resolve(current.sourcePath))) {
      await io.rm(current.sourcePath, { force: true })
    }
  }
  for (const file of backup.manifest.files) {
    const bytes = Buffer.from(
      await io.readFile(path.join(backup.path, ...file.relativePath.split("/")))
    )
    await io.mkdir(path.dirname(file.sourcePath), { recursive: true })
    await writeAtomically(io, file.sourcePath, bytes)
  }
}
