import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { posix, win32 } from "node:path"
import type { Driver } from "@rowhound/driver-api"

export interface ImportedConnection {
  driverId: string
  name: string
  config: Record<string, string>
  secrets: Record<string, string>
}

export interface PlatformPathContext {
  platform?: NodeJS.Platform
  env?: Record<string, string | undefined>
  homeDir?: string
}

export function importFromUrl(url: string, drivers: readonly Driver[]): ImportedConnection {
  const trimmed = url.trim()
  if (!trimmed) {
    throw new Error("Connection URL is empty")
  }

  for (const driver of drivers) {
    if (!driver.parseUrl) continue
    try {
      const { config, secrets } = driver.parseUrl(trimmed)
      const labelHost = config.host || config.socketDir || config.path || driver.displayName
      const labelDb = config.database ? `/${config.database}` : ""
      return {
        driverId: driver.id,
        name: `${labelHost}${labelDb}`,
        config,
        secrets,
      }
    } catch {
      // Try next driver
    }
  }

  throw new Error("No registered driver can parse this connection URL")
}

function splitPgPassLine(line: string): string[] | null {
  const fields: string[] = []
  let current = ""
  let escaping = false

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (escaping) {
      current += ch
      escaping = false
    } else if (ch === "\\") {
      escaping = true
    } else if (ch === ":" && fields.length < 4) {
      fields.push(current)
      current = ""
    } else {
      current += ch
    }
  }
  if (escaping) {
    current += "\\"
  }
  fields.push(current)
  return fields.length === 5 ? fields : null
}

export function parsePgPass(content: string): ImportedConnection[] {
  const results: ImportedConnection[] = []

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue

    const parts = splitPgPassLine(line)
    if (!parts) continue

    const [hostname, port, database, username, password] = parts
    const config: Record<string, string> = {}
    const secrets: Record<string, string> = {}

    if (hostname && hostname !== "*") config.host = hostname
    if (port && port !== "*") config.port = port
    if (database && database !== "*") config.database = database
    if (username && username !== "*") config.user = username
    if (password) secrets.password = password

    const nameHost = config.host ?? "localhost"
    const nameDb = config.database ? `/${config.database}` : ""
    results.push({
      driverId: "postgres",
      name: `${nameHost}${nameDb}`,
      config,
      secrets,
    })
  }

  return results
}

export function resolvePgPassPath(ctx: PlatformPathContext = {}): string {
  const platform = ctx.platform ?? process.platform
  const env = ctx.env ?? process.env
  const home = ctx.homeDir ?? homedir()

  if (env.PGPASSFILE?.trim()) {
    return env.PGPASSFILE.trim()
  }
  if (platform === "win32") {
    const appData = env.APPDATA || win32.join(home, "AppData", "Roaming")
    return win32.join(appData, "postgresql", "pgpass.conf")
  }
  return posix.join(home, ".pgpass")
}

export function importFromPgPassFile(ctx?: PlatformPathContext): ImportedConnection[] {
  const filePath = resolvePgPassPath(ctx)
  if (!existsSync(filePath)) return []
  return parsePgPass(readFileSync(filePath, "utf8"))
}

export function parsePgServiceConf(content: string): ImportedConnection[] {
  const results: ImportedConnection[] = []
  let currentName: string | null = null
  let currentConfig: Record<string, string> = {}
  let currentSecrets: Record<string, string> = {}

  const flush = () => {
    if (currentName !== null) {
      results.push({
        driverId: "postgres",
        name: currentName,
        config: currentConfig,
        secrets: currentSecrets,
      })
    }
    currentName = null
    currentConfig = {}
    currentSecrets = {}
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue

    if (line.startsWith("[") && line.endsWith("]")) {
      flush()
      const section = line.slice(1, -1).trim()
      if (section) {
        currentName = section
      }
      continue
    }

    if (currentName === null) continue

    const eqIdx = line.indexOf("=")
    if (eqIdx === -1) continue
    const key = line.slice(0, eqIdx).trim().toLowerCase()
    const value = line.slice(eqIdx + 1).trim()
    if (!key) continue

    switch (key) {
      case "host":
        if (value.startsWith("/")) {
          currentConfig.socketDir = value
        } else {
          currentConfig.host = value
        }
        break
      case "port":
        currentConfig.port = value
        break
      case "dbname":
      case "database":
        currentConfig.database = value
        break
      case "user":
        currentConfig.user = value
        break
      case "password":
        currentSecrets.password = value
        break
      case "sslmode":
        currentConfig.sslmode = value
        break
      case "sslrootcert":
        currentConfig.sslrootcert = value
        break
      case "sslcert":
        currentConfig.sslcert = value
        break
      case "sslkey":
        currentConfig.sslkey = value
        break
      case "connect_timeout":
        currentConfig.connectTimeout = value
        break
      case "statement_timeout":
        currentConfig.statementTimeout = value
        break
      case "application_name":
        currentConfig.applicationName = value
        break
      case "keepalives_idle":
        currentConfig.keepAlive = value
        break
    }
  }

  flush()
  return results
}

export function resolvePgServicePaths(ctx: PlatformPathContext = {}): string[] {
  const platform = ctx.platform ?? process.platform
  const env = ctx.env ?? process.env
  const home = ctx.homeDir ?? homedir()
  const paths: string[] = []

  if (env.PGSERVICEFILE?.trim()) {
    paths.push(env.PGSERVICEFILE.trim())
  } else if (platform === "win32") {
    const appData = env.APPDATA || win32.join(home, "AppData", "Roaming")
    paths.push(win32.join(appData, "postgresql", ".pg_service.conf"))
  } else {
    paths.push(posix.join(home, ".pg_service.conf"))
  }

  if (platform === "win32") {
    if (env.PGSYSCONFDIR?.trim()) {
      paths.push(win32.join(env.PGSYSCONFDIR.trim(), "pg_service.conf"))
    }
  } else {
    if (env.PGSYSCONFDIR?.trim()) {
      paths.push(posix.join(env.PGSYSCONFDIR.trim(), "pg_service.conf"))
    }
    paths.push("/etc/postgresql-common/pg_service.conf")
    paths.push("/etc/pg_service.conf")
  }

  return paths
}

export function importFromPgServiceFiles(ctx?: PlatformPathContext): ImportedConnection[] {
  const seen = new Set<string>()
  const imported: ImportedConnection[] = []

  for (const filePath of resolvePgServicePaths(ctx)) {
    if (!existsSync(filePath)) continue
    for (const entry of parsePgServiceConf(readFileSync(filePath, "utf8"))) {
      if (!seen.has(entry.name)) {
        seen.add(entry.name)
        imported.push(entry)
      }
    }
  }

  return imported
}
