import type * as DuckDbBinding from "@duckdb/node-bindings"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { createDriverError } from "@rowhound/driver-api"

type Binding = typeof DuckDbBinding

/** What `duckdb.node` calls DuckDB's library, which it looks for in its own folder. */
export const LIBRARY_NAMES: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "libduckdb.dylib",
  linux: "libduckdb.so",
  win32: "duckdb.dll",
}

/** Homebrew's folders, and those where a downloaded library is usually put. */
const SYSTEM_FOLDERS: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: ["/opt/homebrew/lib", "/usr/local/lib"],
  linux: ["/home/linuxbrew/.linuxbrew/lib", "/usr/local/lib", "/usr/lib64", "/usr/lib"],
}

const INSTALL_HELP =
  process.platform === "win32"
    ? `run this in PowerShell: $env:DUCKDB_INSTALL="shared"; irm https://install.duckdb.org/install.ps1 | iex`
    : `run this in a terminal: ${process.platform === "darwin" ? "brew install duckdb, or: " : ""}curl https://install.duckdb.org | DUCKDB_INSTALL=shared bash`

export interface InstalledLibrariesOptions {
  platform: NodeJS.Platform
  home: string
  localAppData?: string
}

/** The DuckDB 2 libraries on this computer, best first. */
export function installedLibraries(options: InstalledLibrariesOptions): string[] {
  const { platform, home, localAppData } = options
  const name = LIBRARY_NAMES[platform]
  if (!name) return []
  // DuckDB's own installer uses <version>/release_<platform>/ in here.
  const installs =
    platform === "win32"
      ? join(localAppData ?? join(home, "AppData/Local"), "duckdb/lib")
      : join(home, ".duckdb/lib")
  const versions = foldersIn(installs)
    .filter((version) => version.startsWith("2."))
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
  return [
    ...versions.flatMap((version) =>
      foldersIn(join(installs, version)).map((build) => join(installs, version, build)),
    ),
    ...(SYSTEM_FOLDERS[platform] ?? []),
  ]
    .map((folder) => join(folder, name))
    .filter((path) => existsSync(path))
}

function foldersIn(path: string): string[] {
  try {
    return readdirSync(path).filter((name) => !name.startsWith("."))
  } catch {
    return []
  }
}

/**
 * Puts the addon in a folder of its own beside a link to the library, and returns the addon's
 * path there. Windows needs a special right to make links, so it gets a copy.
 */
function prepareAddon(addon: string, library: string, folder: string): string {
  const code = readFileSync(addon)
  const { size, mtimeMs } = statSync(library)
  const key = createHash("sha256")
    .update(code)
    .update(`${library} ${size} ${mtimeMs}`)
    .digest("hex")
    .slice(0, 16)
  const target = join(folder, key)
  const prepared = join(target, "duckdb.node")
  if (existsSync(prepared)) return prepared

  mkdirSync(folder, { recursive: true, mode: 0o700 })
  // Another Worker may do the same at this moment, so the finished folder appears in one step.
  const temporary = mkdtempSync(join(folder, ".new-"))
  try {
    writeFileSync(join(temporary, "duckdb.node"), code)
    const beside = join(temporary, LIBRARY_NAMES[process.platform]!)
    if (process.platform === "win32") copyFileSync(library, beside)
    else symlinkSync(library, beside)
    renameSync(temporary, target)
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true })
    if (!existsSync(prepared)) throw error
  }
  for (const old of foldersIn(folder)) {
    if (old === key) continue
    try {
      rmSync(join(folder, old), { recursive: true, force: true })
    } catch {
      // Windows keeps files that another running Rowhound has loaded.
    }
  }
  return prepared
}

/** Loads the addon with the first of `libraries` that works. `folder` keeps what that needs. */
export function loadWithLibrary(addon: string, libraries: string[], folder: string): Binding {
  const problems: string[] = []
  for (const library of libraries) {
    try {
      const binding = require(prepareAddon(addon, library, folder)) as Binding
      const version = binding.library_version()
      if (/^v?2\./.test(version)) return binding
      problems.push(`${library} is version ${version}`)
    } catch (error) {
      problems.push(`${library} did not load: ${error instanceof Error ? error.message : error}`)
    }
  }
  const [found, after] =
    problems.length === 0
      ? ["DuckDB is not installed.", "then connect again"]
      : [`Rowhound cannot use the installed DuckDB: ${problems.join("; ")}.`, "then restart Rowhound"]
  throw createDriverError(
    "other",
    `${found} Rowhound needs version 2 of DuckDB's library, which the duckdb command alone does not include. To install it, ${INSTALL_HELP} – ${after}.`,
  )
}

let loaded: Binding | undefined

/** DuckDB, if `loadDuckDb` has loaded it. */
export const loadedDuckDb = () => loaded

/**
 * Loads DuckDB, or rejects with how to install it. A package holds only DuckDB's small addon and
 * uses the library that the user installed. The app says in the environment where the addon is and
 * which folder to use. Without them this uses the library that npm installs beside the addon.
 */
export function loadDuckDb(): Binding {
  if (loaded) return loaded
  const addon = Bun.env.ROWHOUND_DUCKDB_ADDON
  const folder = Bun.env.ROWHOUND_DUCKDB_FOLDER
  loaded =
    addon && folder
      ? loadWithLibrary(
          addon,
          installedLibraries({
            platform: process.platform,
            home: homedir(),
            localAppData: Bun.env.LOCALAPPDATA,
          }),
          folder,
        )
      : (require("@duckdb/node-bindings") as Binding)
  return loaded
}
