import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import {
  createDriverError,
  replaceFile,
  throwIfCancelled,
  type BackupControl,
  type BackupOptions,
  type BackupResult,
} from "@rowhound/driver-api"

interface PgDump {
  path: string
  major: number
}

const quoteName = (name: string) => `"${name.replaceAll('"', '""')}"`

/**
 * Folders that may hold pg_dump. An app that is not started from a terminal gets a short PATH, and
 * installers do not always add their folder to it.
 */
function pgDumpFolders(): string[] {
  const inside = (parent: string, name: RegExp, ...rest: string[]) => {
    try {
      return readdirSync(parent)
        .filter((entry) => name.test(entry))
        .map((entry) => join(parent, entry, ...rest))
    } catch {
      return []
    }
  }
  const onPath = (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":").filter(Boolean)
  if (process.platform === "win32") {
    return [...onPath, ...inside(join(process.env.ProgramFiles ?? "C:\\Program Files", "PostgreSQL"), /./, "bin")]
  }
  const homebrew = ["/opt/homebrew/opt", "/usr/local/opt", "/home/linuxbrew/.linuxbrew/opt"]
  return [
    ...onPath,
    ...homebrew.flatMap((folder) => inside(folder, /^(postgresql|libpq)(@\d+)?$/, "bin")),
    ...inside("/Applications/Postgres.app/Contents/Versions", /./, "bin"),
    ...inside("/Library/PostgreSQL", /./, "bin"),
    ...inside("/usr/lib/postgresql", /./, "bin"),
    ...inside("/usr", /^pgsql-\d+$/, "bin"),
  ]
}

function findPgDumps(): PgDump[] {
  const program = process.platform === "win32" ? "pg_dump.exe" : "pg_dump"
  const paths = new Set(pgDumpFolders().map((folder) => join(folder, program)))
  return [...paths].filter(existsSync).flatMap((path) => {
    try {
      const { stdout } = Bun.spawnSync([path, "--version"], { stderr: "ignore", windowsHide: true })
      const major = /\) (\d+)/.exec(stdout.toString())?.[1]
      return major ? [{ path, major: Number(major) }] : []
    } catch {
      return []
    }
  })
}

/** pg_dump refuses a server that is newer than itself, and writes for its own version. */
export function choosePgDump(found: PgDump[], serverMajor: number): string {
  const [best] = found.filter(({ major }) => major >= serverMajor).sort((a, b) => a.major - b.major)
  if (best) return best.path
  const newest = Math.max(...found.map(({ major }) => major))
  throw createDriverError(
    "other",
    `${
      found.length > 0
        ? `The server runs PostgreSQL ${serverMajor}, and the newest pg_dump on this computer is version ${newest}.`
        : "Rowhound needs PostgreSQL's pg_dump program for a backup, and did not find it on this computer."
    } Install the PostgreSQL ${serverMajor} client tools or newer, then try again.`,
  )
}

/** The connection as environment variables, since other users can see a program's arguments. */
export function pgDumpEnvironment(
  config: Record<string, string>,
  secrets: Record<string, string>,
  inherited: Record<string, string | undefined>,
): Record<string, string> {
  if (config.sslkey && secrets.sslkeypassphrase) {
    throw createDriverError(
      "other",
      "Rowhound cannot back up a connection with a client key that has a passphrase, because pg_dump would ask for it in a terminal.",
    )
  }
  const environment: Record<string, string> = {}
  for (const [name, value] of Object.entries(inherited)) {
    if (value !== undefined && !name.toUpperCase().startsWith("PG")) environment[name] = value
  }
  const sslmode = config.sslmode || "prefer"
  const timeout = Number(config.connectTimeout || NaN)
  const connection = {
    PGHOST: config.socketDir?.trim().replace(/(?<=.)\/+$/, "") || config.host?.trim() || "localhost",
    PGPORT: config.port || "5432",
    PGDATABASE: config.database,
    PGUSER: config.user,
    PGPASSWORD: secrets.password,
    PGAPPNAME: config.applicationName?.trim() || "Rowhound",
    PGSSLMODE: sslmode,
    PGSSLROOTCERT: config.sslrootcert || (sslmode === "verify-full" ? "system" : undefined),
    PGSSLCERT: config.sslcert,
    PGSSLKEY: config.sslkey,
    PGCONNECT_TIMEOUT: timeout >= 0 ? String(Math.floor(timeout)) : undefined,
    // English messages, which readPgDumpMessages understands.
    LC_ALL: "C",
    LC_MESSAGES: "C",
  }
  for (const [name, value] of Object.entries(connection)) if (value) environment[name] = value
  return environment
}

export function pgDumpArguments({ contents, scope }: BackupOptions, file: string): string[] {
  const list = [`--file=${file}`, "--no-password", "--verbose"]
  if (contents !== "all") list.push(contents === "structure" ? "--schema-only" : "--data-only")
  if (scope) {
    // Quotes make a name stand for itself instead of a pattern.
    const schema = quoteName(scope.schema)
    list.push(
      "--strict-names",
      scope.table === undefined ? `--schema=${schema}` : `--table=${schema}.${quoteName(scope.table)}`,
    )
  }
  return list
}

/** pg_dump writes its progress, warnings and errors as lines of one text. */
export function readPgDumpMessages(output: string): { warnings: string[]; error: string | null } {
  const warnings: string[][] = []
  const errors: string[][] = []
  let current: string[] | null = null
  for (const line of output.trimEnd().split(/\r?\n/)) {
    const message = /^pg_dump(?:\.exe)?: (?:(warning|error|detail|hint): )?(.*)$/.exec(line)
    const kind = message?.[1]
    if (kind === "warning" || kind === "error") {
      current = [message![2]!]
      const list = kind === "warning" ? warnings : errors
      list.push(current)
    } else if (message && !kind) {
      current = null
    } else {
      // A detail, a hint, or a further line of the same message.
      current?.push(message ? message[2]! : line)
    }
  }
  return {
    warnings: warnings.map((lines) => lines.join(" ")),
    error: errors.length > 0 ? errors.map((lines) => lines.join("\n")).join("\n") : null,
  }
}

export async function writePostgresBackup(
  connection: { config: Record<string, string>; secrets: Record<string, string>; serverMajor: number },
  options: BackupOptions,
  control: BackupControl,
): Promise<BackupResult> {
  const environment = pgDumpEnvironment(connection.config, connection.secrets, process.env)
  const program = choosePgDump(findPgDumps(), connection.serverMajor)
  return replaceFile(options.destinationPath, async (file) => {
    throwIfCancelled(control.signal)
    const child = Bun.spawn([program, ...pgDumpArguments(options, file)], {
      env: environment,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      windowsHide: true,
    })
    const stop = () => child.kill()
    control.signal.addEventListener("abort", stop)
    try {
      let output = ""
      let shown = 0
      const decoder = new TextDecoder()
      for await (const chunk of child.stderr) {
        output += decoder.decode(chunk, { stream: true })
        const end = output.lastIndexOf("\n") + 1
        const tables = output.slice(shown, end).matchAll(/^pg_dump(?:\.exe)?: dumping contents of table "(.*)"\r?$/gm)
        for (const [, object] of tables) control.onProgress({ object: object! })
        shown = end
      }
      const exitCode = await child.exited
      throwIfCancelled(control.signal)
      const { warnings, error } = readPgDumpMessages(output)
      if (exitCode !== 0) {
        throw createDriverError("other", error || output.trim() || `pg_dump stopped with code ${exitCode}`)
      }
      return { warnings }
    } finally {
      control.signal.removeEventListener("abort", stop)
    }
  })
}
