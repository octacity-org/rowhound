import { renameSync, rmSync } from "node:fs"
import { open } from "node:fs/promises"
import { dirname, join } from "node:path"
import { createDriverError } from "./types.ts"

export type BackupContents = "all" | "structure" | "data"

export interface BackupOptions {
  destinationPath: string
  contents: BackupContents
  /** One schema, or one table or view of it. Without a scope, the whole database. */
  scope?: { schema: string; table?: string }
}

export interface BackupProgress {
  /** The table that is being written. */
  object: string
  /** Its rows so far, if the driver counts them. */
  rowsWritten?: number
}

export interface BackupResult {
  /** What the file does not hold, or holds differently. */
  warnings: string[]
}

/** How a driver reports on a backup, and hears that it should stop. */
export interface BackupControl {
  onProgress(progress: BackupProgress): void
  signal: AbortSignal
}

export type BackupWriter = (chunk: string | Uint8Array) => Promise<void>

export function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw createDriverError("cancelled", "Backup cancelled")
}

/**
 * Gives `write` the path of a hidden file beside `destinationPath`, and puts that file in its place
 * once `write` succeeds. After a failure, what was at `destinationPath` is still there.
 */
export async function replaceFile<T>(
  destinationPath: string,
  write: (temporaryPath: string) => Promise<T>,
): Promise<T> {
  const temporaryPath = join(
    dirname(destinationPath),
    `.rowhound-backup-${process.pid}-${crypto.randomUUID()}.tmp`,
  )
  try {
    const result = await write(temporaryPath)
    renameSync(temporaryPath, destinationPath)
    return result
  } catch (error) {
    rmSync(temporaryPath, { force: true })
    throw error
  }
}

/** Like `replaceFile`, for a backup that the driver writes itself. */
export function writeBackupFile<T>(
  destinationPath: string,
  signal: AbortSignal,
  write: (writer: BackupWriter) => Promise<T>,
): Promise<T> {
  return replaceFile(destinationPath, async (temporaryPath) => {
    const file = await open(temporaryPath, "wx")
    try {
      return await write(async (chunk) => {
        throwIfCancelled(signal)
        await file.writeFile(chunk)
      })
    } finally {
      await file.close()
    }
  })
}
