import { basename, extname } from "node:path"
import { selectFiles, type SelectFilesOptions } from "@solo/solid"
import type { Driver, DriverError } from "@rowhound/driver-api"
import type { SavedConnection, SshConnectionSettings } from "./store.ts"

export type ConnectionTestStep = "SSH" | "TCP or socket" | "TLS" | "authentication"

export type ConnectionTestResult =
  | { ok: true; durationMs: number }
  | { ok: false; step: ConnectionTestStep; message: string; durationMs: number }

export interface ActiveSshTunnel {
  localHost: string
  localPort: number
  close(): Promise<void>
}

export interface TestConnectionInput {
  driver: Driver
  config: Record<string, string>
  secrets: Record<string, string>
  ssh?: SshConnectionSettings
  openSshTunnel?: (params: {
    ssh: SshConnectionSettings
    remoteHost: string
    remotePort: number
    secrets: Record<string, string>
  }) => Promise<ActiveSshTunnel>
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

export function classifyConnectionError(error: unknown, inSshPhase: boolean): ConnectionTestStep {
  if (inSshPhase) {
    return "SSH"
  }
  const kind = extractKind(error)
  if (kind === "auth") return "authentication"
  if (kind === "tls") return "TLS"

  const msg = extractMessage(error)
  if (/tls|ssl|certificate|handshake|x509|self[- ]signed/i.test(msg)) {
    return "TLS"
  }
  if (/password|auth|28p01|28000|permission denied|invalid credentials/i.test(msg)) {
    return "authentication"
  }
  return "TCP or socket"
}

export async function testConnection(input: TestConnectionInput): Promise<ConnectionTestResult> {
  const started = performance.now()
  let tunnel: ActiveSshTunnel | null = null
  let effectiveConfig = { ...input.config }

  try {
    if (input.driver.network && input.ssh?.enabled) {
      if (!input.openSshTunnel) {
        return {
          ok: false,
          step: "SSH",
          message: "SSH tunnel provider is not configured",
          durationMs: performance.now() - started,
        }
      }
      const { hostField, portField } = input.driver.network
      const remoteHost = input.config[hostField]?.trim() || "127.0.0.1"
      const remotePort = Number(input.config[portField]) || 5432
      try {
        tunnel = await input.openSshTunnel({
          ssh: input.ssh,
          remoteHost,
          remotePort,
          secrets: input.secrets,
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

export const DATABASE_FILE_EXTENSIONS = [".sqlite", ".db", ".zova"] as const

export function connectionFromDatabaseFile(filePath: string): SavedConnection | null {
  const trimmed = filePath.trim()
  if (!trimmed) return null
  const ext = extname(trimmed).toLowerCase()
  const name = basename(trimmed.replace(/\\/g, "/"))

  if (ext === ".sqlite" || ext === ".db") {
    return {
      id: crypto.randomUUID(),
      name,
      driverId: "sqlite",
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
