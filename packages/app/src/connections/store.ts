import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { appPaths, credentials, ensureDir } from "@solo/solid"
import type { SshTunnelConfig, SshTunnelSecrets } from "@rowhound/driver-api"
import { resolveConnectionColour, type ConnectionColour } from "../safeguards.ts"

export const CONNECTIONS_SCHEMA_VERSION = 1

export const SSH_SECRET_FIELDS = ["sshPassword", "sshPassphrase"] as const

export interface SavedSshConfig extends SshTunnelConfig {
  enabled: boolean
}

export interface SavedConnection {
  id: string
  name: string
  driverId: string
  config: Record<string, string>
  ssh?: SavedSshConfig
  colour?: ConnectionColour | null
  label?: string
  readOnly: boolean
  confirmWrites: boolean
}

export interface ConnectionsFile {
  version: number
  connections: SavedConnection[]
}

export interface CredentialVault {
  write(url: string, username: string, secret: string | Uint8Array): Promise<void>
  read(url: string): Promise<{ username: string; secret: string } | null>
  delete(url: string): Promise<boolean>
}

export interface ConnectionStoreOptions {
  /** Override config directory (defaults to Solo's `appPaths().config`). */
  configDir?: string
  /** Override credential vault (defaults to Solo's `credentials`). */
  vault?: CredentialVault
}

export interface ConnectionStore {
  readonly filePath: string
  load(): Promise<SavedConnection[]>
  saveConnection(
    connection: SavedConnection,
    secrets?: Record<string, string>,
    driverSecretFields?: readonly string[],
  ): Promise<void>
  loadSecrets(id: string, secretFields: readonly string[]): Promise<Record<string, string>>
  deleteConnection(id: string, secretFields?: readonly string[]): Promise<void>
}

/**
 * Each secret field gets its own vault URL (`rowhound://<id>/<field>`) because
 * Solo's `credentials.read(url)` / `credentials.delete(url)` key entries by URL
 * rather than `(url, username)`.
 */
export function secretUrl(connectionId: string, field: string): string {
  return `rowhound://${encodeURIComponent(connectionId)}/${encodeURIComponent(field)}`
}

export function extractSshTunnelSecrets(secrets: Record<string, string>): SshTunnelSecrets {
  return {
    ...(secrets.sshPassword ? { password: secrets.sshPassword } : {}),
    ...(secrets.sshPassphrase ? { passphrase: secrets.sshPassphrase } : {}),
  }
}

function normalizeConnection(raw: Record<string, unknown>): SavedConnection {
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : crypto.randomUUID()
  const name = typeof raw.name === "string" ? raw.name : "Untitled connection"
  const driverId = typeof raw.driverId === "string" ? raw.driverId : ""
  const rawConfig =
    raw.config && typeof raw.config === "object" ? (raw.config as Record<string, unknown>) : {}
  const config: Record<string, string> = {}
  for (const [k, v] of Object.entries(rawConfig)) {
    if (typeof v === "string") config[k] = v
    else if (v !== null && v !== undefined) config[k] = String(v)
  }

  let ssh: SavedSshConfig | undefined
  if (raw.ssh && typeof raw.ssh === "object") {
    const s = raw.ssh as Record<string, unknown>
    const user =
      typeof s.user === "string" && s.user
        ? s.user
        : typeof s.username === "string" && s.username
          ? s.username
          : undefined
    ssh = {
      enabled: Boolean(s.enabled),
      host: typeof s.host === "string" ? s.host : "",
      ...(typeof s.port === "number" ? { port: s.port } : {}),
      ...(user ? { user } : {}),
      ...(typeof s.identityFile === "string" && s.identityFile
        ? { identityFile: s.identityFile }
        : {}),
      ...(typeof s.knownHostsFile === "string" && s.knownHostsFile
        ? { knownHostsFile: s.knownHostsFile }
        : {}),
      ...(typeof s.sshBinary === "string" && s.sshBinary ? { sshBinary: s.sshBinary } : {}),
      ...(typeof s.connectTimeoutMs === "number" ? { connectTimeoutMs: s.connectTimeoutMs } : {}),
    }
  }

  const colour = resolveConnectionColour(typeof raw.colour === "string" ? raw.colour : null)
  const label = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : undefined

  return {
    id,
    name,
    driverId,
    config,
    ...(ssh ? { ssh } : {}),
    ...(colour ? { colour } : {}),
    ...(label ? { label } : {}),
    readOnly: Boolean(raw.readOnly),
    confirmWrites: Boolean(raw.confirmWrites),
  }
}

function backupPathForVersion(configDir: string, oldVersion: number): string {
  const base = join(configDir, `connections.v${oldVersion}.backup.json`)
  if (!existsSync(base)) return base
  return join(configDir, `connections.v${oldVersion}.${Date.now()}.backup.json`)
}

function migrateConnectionsFile(raw: Record<string, unknown>): ConnectionsFile {
  const items = Array.isArray(raw.connections) ? raw.connections : []
  return {
    version: CONNECTIONS_SCHEMA_VERSION,
    connections: items
      .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"))
      .map(normalizeConnection),
  }
}

export function createConnectionStore(options: ConnectionStoreOptions = {}): ConnectionStore {
  const configDir = options.configDir ?? appPaths().config
  const vault: CredentialVault = options.vault ?? credentials
  const filePath = join(configDir, "connections.json")

  function ensureConfigDir(): void {
    if (options.configDir) {
      mkdirSync(configDir, { recursive: true })
    } else {
      ensureDir(configDir)
    }
  }

  function writeFileAtomic(connections: SavedConnection[]): void {
    ensureConfigDir()
    const payload: ConnectionsFile = {
      version: CONNECTIONS_SCHEMA_VERSION,
      connections,
    }
    const tmpPath = join(configDir, `.connections.${crypto.randomUUID()}.tmp`)
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8")
    renameSync(tmpPath, filePath)
  }

  async function load(): Promise<SavedConnection[]> {
    if (!existsSync(filePath)) {
      return []
    }
    const text = readFileSync(filePath, "utf8")
    const parsed = JSON.parse(text) as Record<string, unknown>
    const fileVersion = typeof parsed.version === "number" ? parsed.version : 0

    if (fileVersion > CONNECTIONS_SCHEMA_VERSION) {
      throw new Error(
        `connections.json version ${fileVersion} is newer than this version of Rowhound supports (${CONNECTIONS_SCHEMA_VERSION})`,
      )
    }

    if (fileVersion < CONNECTIONS_SCHEMA_VERSION) {
      const backupPath = backupPathForVersion(configDir, fileVersion)
      copyFileSync(filePath, backupPath)
      const migrated = migrateConnectionsFile(parsed)
      writeFileAtomic(migrated.connections)
      return migrated.connections
    }

    const items = Array.isArray(parsed.connections) ? parsed.connections : []
    return items
      .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"))
      .map(normalizeConnection)
  }

  async function saveConnection(
    connection: SavedConnection,
    secrets: Record<string, string> = {},
    driverSecretFields: readonly string[] = [],
  ): Promise<void> {
    const secretFieldSet = new Set<string>([
      ...driverSecretFields,
      ...SSH_SECRET_FIELDS,
      ...Object.keys(secrets),
    ])

    const sanitizedConfig: Record<string, string> = {}
    for (const [k, v] of Object.entries(connection.config)) {
      if (!secretFieldSet.has(k)) {
        sanitizedConfig[k] = v
      }
    }

    const sanitized: SavedConnection = {
      ...connection,
      config: sanitizedConfig,
      colour: resolveConnectionColour(connection.colour ?? null),
    }

    const existing = await load()
    const index = existing.findIndex((c) => c.id === sanitized.id)
    if (index === -1) {
      existing.push(sanitized)
    } else {
      existing[index] = sanitized
    }
    writeFileAtomic(existing)

    for (const [field, value] of Object.entries(secrets)) {
      const url = secretUrl(sanitized.id, field)
      if (value.length > 0) {
        await vault.write(url, field, value)
      } else {
        await vault.delete(url)
      }
    }
  }

  async function loadSecrets(
    id: string,
    secretFields: readonly string[],
  ): Promise<Record<string, string>> {
    const result: Record<string, string> = {}
    for (const field of secretFields) {
      const entry = await vault.read(secretUrl(id, field))
      if (entry) {
        result[field] = entry.secret
      }
    }
    return result
  }

  async function deleteConnection(
    id: string,
    secretFields: readonly string[] = [],
  ): Promise<void> {
    const existing = await load()
    const next = existing.filter((c) => c.id !== id)
    writeFileAtomic(next)

    const fieldsToDelete = new Set<string>([...secretFields, ...SSH_SECRET_FIELDS])
    for (const field of fieldsToDelete) {
      await vault.delete(secretUrl(id, field))
    }
  }

  return {
    filePath,
    load,
    saveConnection,
    loadSecrets,
    deleteConnection,
  }
}
