import { basename, extname } from "node:path"
import {
  selectFiles,
  selectSavePath,
  type SelectFilesOptions,
  type SelectSavePathOptions,
} from "@solo/solid"
import {
  createSystemSshTunnel,
  DriverConnection,
  type Driver,
  type DriverError,
  type SshTunnelFactory,
  type WorkerLike,
} from "@rowhound/driver-api"
import { extractSshTunnelSecrets, type SavedConnection, type SavedSshConfig } from "./store.ts"

export type ConnectionTestStep = "SSH" | "TCP or socket" | "TLS" | "authentication"

export type ConnectionTestResult =
  | { ok: true; durationMs: number }
  | { ok: false; step?: ConnectionTestStep; message: string; durationMs: number }

export interface TestConnectionInput {
  driver: Driver
  config: Record<string, string>
  secrets: Record<string, string>
  ssh?: SavedSshConfig
  /**
   * Worker factory for testing through the real `DriverConnection` Worker path.
   * When omitted, falls back to calling `driver.connect` directly (still using
   * `createSystemSshTunnel` when SSH is enabled).
   */
  createWorker?: () => WorkerLike
  /** Override SSH tunnel factory (defaults to `@rowhound/driver-api`'s `createSystemSshTunnel`). */
  createSshTunnel?: SshTunnelFactory
}

function extractMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message)
  }
  return String(error)
}

function extractKind(error: unknown): DriverError["kind"] | null {
  if (typeof error === "object" && error !== null && "kind" in error) {
    return (error as DriverError).kind
  }
  return null
}

const TLS_ERROR_RE = /tls|ssl|certificate|handshake|x509|self[- ]signed/i
const AUTH_ERROR_RE = /password|auth|28p01|28000|permission denied|invalid credentials/i
const SSH_ERROR_RE = /\bssh\b|host key|port forwarding|known_hosts|passphrase|tunnel/i
const NETWORK_ERROR_RE =
  /econnrefused|enotfound|etimedout|ehostunreach|econnreset|enoent|eai_again|socket|connection refused|timed out|unreachable|could not connect/i

export function classifyConnectionError(
  error: unknown,
  inSshPhase: boolean,
): ConnectionTestStep | undefined {
  if (inSshPhase) {
    return "SSH"
  }
  const msg = extractMessage(error)
  if (SSH_ERROR_RE.test(msg)) {
    return "SSH"
  }

  const kind = extractKind(error)
  if (kind === "auth" || AUTH_ERROR_RE.test(msg)) return "authentication"
  if (kind === "tls" || TLS_ERROR_RE.test(msg)) return "TLS"
  if (kind === "connection-lost" || NETWORK_ERROR_RE.test(msg)) return "TCP or socket"

  // Post-login or other driver errors (e.g. PostgreSQL 3D000 nonexistent database)
  // should surface their own message without blaming a network/auth step.
  return undefined
}

export async function testConnection(input: TestConnectionInput): Promise<ConnectionTestResult> {
  const started = performance.now()
  const useSsh = Boolean(input.driver.network && input.ssh?.enabled)
  const sshTunnelFactory = input.createSshTunnel ?? createSystemSshTunnel

  if (input.createWorker) {
    let sshFailed = false
    const wrappedSshTunnel: SshTunnelFactory = async (params) => {
      try {
        return await sshTunnelFactory(params)
      } catch (err) {
        sshFailed = true
        throw err
      }
    }

    const conn = new DriverConnection({
      createWorker: input.createWorker,
      config: input.config,
      secrets: input.secrets,
      readOnly: true,
      network: input.driver.network,
      ...(useSsh && input.ssh
        ? {
            ssh: {
              config: input.ssh,
              secrets: extractSshTunnelSecrets(input.secrets),
              createTunnel: wrappedSshTunnel,
            },
          }
        : {}),
    })
    try {
      await conn.openSession()
      return { ok: true, durationMs: performance.now() - started }
    } catch (error) {
      return {
        ok: false,
        step: classifyConnectionError(error, sshFailed),
        message: extractMessage(error),
        durationMs: performance.now() - started,
      }
    } finally {
      try {
        await conn.close()
      } catch {
        // ignore close error after test
      }
    }
  }

  // Fallback path when no Worker factory is provided
  let tunnel: Awaited<ReturnType<SshTunnelFactory>> | null = null
  let effectiveConfig = { ...input.config }

  try {
    if (useSsh && input.driver.network && input.ssh) {
      const { hostField, portField } = input.driver.network
      const remoteHost = input.config[hostField]?.trim() || "127.0.0.1"
      const remotePort = Number(input.config[portField]) || 5432
      try {
        tunnel = await sshTunnelFactory({
          config: input.ssh,
          secrets: extractSshTunnelSecrets(input.secrets),
          remoteHost,
          remotePort,
          onDrop: () => {},
        })
      } catch (error) {
        return {
          ok: false,
          step: "SSH",
          message: extractMessage(error),
          durationMs: performance.now() - started,
        }
      }
      effectiveConfig = {
        ...effectiveConfig,
        [hostField]: tunnel.localHost,
        [portField]: String(tunnel.localPort),
      }
    }

    try {
      const session = await input.driver.connect(effectiveConfig, input.secrets, {
        readOnly: true,
      })
      try {
        await session.close()
      } catch {
        // ignore close error after successful connect
      }
      return { ok: true, durationMs: performance.now() - started }
    } catch (error) {
      return {
        ok: false,
        step: classifyConnectionError(error, false),
        message: extractMessage(error),
        durationMs: performance.now() - started,
      }
    }
  } finally {
    if (tunnel) {
      try {
        await tunnel.close()
      } catch {
        // ignore tunnel cleanup error
      }
    }
  }
}

export const DATABASE_FILE_EXTENSIONS = [".sqlite", ".db", ".duckdb", ".zova"] as const

export function connectionFromDatabaseFile(filePath: string): SavedConnection | null {
  const trimmed = filePath.trim()
  if (!trimmed) return null
  const ext = extname(trimmed).toLowerCase()
  const name = basename(trimmed.replace(/\\/g, "/"))

  if (ext === ".sqlite" || ext === ".db" || ext === ".duckdb") {
    return {
      id: crypto.randomUUID(),
      name,
      driverId: ext === ".duckdb" ? "duckdb" : "sqlite",
      config: { path: trimmed },
      readOnly: false,
      confirmWrites: false,
    }
  }

  if (ext === ".zova") {
    return {
      id: crypto.randomUUID(),
      name,
      driverId: "zova",
      config: { path: trimmed },
      readOnly: true,
      confirmWrites: false,
    }
  }

  return null
}

export async function openDatabaseFilesDialog(
  picker: (options?: SelectFilesOptions) => Promise<string[] | null> = selectFiles,
): Promise<SavedConnection[]> {
  const selected = await picker({
    multiple: true,
    prompt: "Open Database",
  })
  if (!selected || selected.length === 0) {
    return []
  }
  const drafts: SavedConnection[] = []
  for (const path of selected) {
    const draft = connectionFromDatabaseFile(path)
    if (draft) drafts.push(draft)
  }
  return drafts
}

/**
 * Asks where to put a new database file and creates it there. Returns a
 * connection that may write to it, or `null` when the user cancels.
 */
export async function createDatabaseFile(
  driver: Driver,
  picker: (options?: SelectSavePathOptions) => Promise<string | null> = selectSavePath,
): Promise<SavedConnection | null> {
  const opensWithDriver = (path: string) =>
    connectionFromDatabaseFile(path)?.driverId === driver.id
  const extension = DATABASE_FILE_EXTENSIONS.find((ext) => opensWithDriver(`database${ext}`))
  if (!driver.createDatabase || !extension) {
    throw new Error(`${driver.displayName} cannot create database files`)
  }

  const chosen = await picker({ suggestedName: `database${extension}` })
  if (!chosen) return null
  const path = opensWithDriver(chosen) ? chosen : `${chosen}${extension}`
  await driver.createDatabase(path)

  const draft = connectionFromDatabaseFile(path)!
  // Zova opens files read-only unless its own form field says otherwise.
  const hasReadOnlyField = driver.connectionFields.some((field) => field.name === "readOnly")
  return {
    ...draft,
    config: { ...draft.config, ...(hasReadOnlyField ? { readOnly: "false" } : {}) },
    readOnly: false,
  }
}
