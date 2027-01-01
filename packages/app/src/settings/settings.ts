import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { appPaths, ensureDir } from "@solo/solid"
import { DEFAULT_RESULT_LIMITS, type ResultLimits } from "../results/result-set"

export const SETTINGS_SCHEMA_VERSION = 1
const BYTES_PER_MEGABYTE = 1024 * 1024

export interface Settings {
  /** How many rows a result fetches at first, and each time the user scrolls to its end. */
  rowsPerPage: number
  /** A result stops fetching at this many rows … */
  maxResultRows: number
  /** … or once its cell text takes this much memory, whichever comes first. */
  maxResultMegabytes: number
}

export const DEFAULT_SETTINGS: Settings = {
  rowsPerPage: DEFAULT_RESULT_LIMITS.page,
  maxResultRows: DEFAULT_RESULT_LIMITS.rows,
  maxResultMegabytes: DEFAULT_RESULT_LIMITS.bytes / BYTES_PER_MEGABYTE,
}

export function resultLimits(settings: Settings): ResultLimits {
  return {
    page: settings.rowsPerPage,
    rows: settings.maxResultRows,
    bytes: settings.maxResultMegabytes * BYTES_PER_MEGABYTE,
  }
}

function isLimit(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1
}

/** Reads a limit typed by the user: a whole number of at least 1, otherwise `null`. */
export function parseLimit(text: string): number | null {
  const digits = text.trim()
  const value = /^\d+$/.test(digits) ? Number(digits) : null
  return isLimit(value) ? value : null
}

export interface SettingsStore {
  readonly filePath: string
  /** Throws when `settings.json` exists but cannot be used. */
  load(): Settings
  /** Throws, without writing, when the existing `settings.json` cannot be used. */
  save(settings: Settings): void
}

export function createSettingsStore(options: { configDir?: string } = {}): SettingsStore {
  const configDir = options.configDir ?? appPaths().config
  const filePath = join(configDir, "settings.json")

  function load(): Settings {
    if (!existsSync(filePath)) return DEFAULT_SETTINGS
    const text = readFileSync(filePath, "utf8")
    let parsed: Record<string, unknown> | null
    try {
      parsed = JSON.parse(text) as Record<string, unknown> | null
    } catch (error) {
      throw new Error(`settings.json is not valid JSON: ${(error as Error).message}`)
    }
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error("settings.json does not contain an object")
    }
    const values = parsed
    if (typeof values.version === "number" && values.version > SETTINGS_SCHEMA_VERSION) {
      throw new Error(
        `settings.json version ${values.version} is newer than this version of Rowhound supports (${SETTINGS_SCHEMA_VERSION})`,
      )
    }
    const limit = (key: keyof Settings): number => {
      const value = values[key] ?? DEFAULT_SETTINGS[key]
      if (!isLimit(value)) {
        throw new Error(`settings.json: ${key} must be a whole number of at least 1`)
      }
      return value
    }
    return {
      rowsPerPage: limit("rowsPerPage"),
      maxResultRows: limit("maxResultRows"),
      maxResultMegabytes: limit("maxResultMegabytes"),
    }
  }

  function save(settings: Settings): void {
    load()
    if (options.configDir) mkdirSync(configDir, { recursive: true })
    else ensureDir(configDir)
    const tmpPath = join(configDir, `.settings.${crypto.randomUUID()}.tmp`)
    const payload = { version: SETTINGS_SCHEMA_VERSION, ...settings }
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8")
    renameSync(tmpPath, filePath)
  }

  return { filePath, load, save }
}
