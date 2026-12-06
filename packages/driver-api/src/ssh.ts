import { spawn, type ChildProcess } from "node:child_process"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createConnection, createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createDriverError, type DriverError } from "./types.ts"

export interface SshTunnelConfig {
  /** SSH hostname or ~/.ssh/config host alias */
  host: string
  /** Optional SSH port (omitted to respect ~/.ssh/config) */
  port?: number
  /** Optional SSH username (omitted to respect ~/.ssh/config) */
  user?: string
  /** Optional path to private key file */
  identityFile?: string
  /** Optional custom known_hosts path */
  knownHostsFile?: string
  /** Optional path to ssh executable (defaults to "ssh") */
  sshBinary?: string
  /** Startup readiness timeout in ms (default 15000) */
  connectTimeoutMs?: number
}

export interface SshTunnelSecrets {
  password?: string
  passphrase?: string
}

export interface SshTunnelHandle {
  readonly localHost: string
  readonly localPort: number
  close(): Promise<void>
}

export interface CreateSshTunnelParams {
  config: SshTunnelConfig
  secrets: SshTunnelSecrets
  remoteHost: string
  remotePort: number
  onDrop: (reason: string) => void
}

export type SshTunnelFactory = (params: CreateSshTunnelParams) => Promise<SshTunnelHandle>

export interface BuildSshArgsInput {
  sshHost: string
  sshPort?: number
  sshUser?: string
  identityFile?: string
  knownHostsFile?: string
  localPort: number
  remoteHost: string
  remotePort: number
}

export function buildSshArgs(input: BuildSshArgsInput): string[] {
  const remoteHost =
    input.remoteHost.includes(":") && !input.remoteHost.startsWith("[")
      ? `[${input.remoteHost}]`
      : input.remoteHost
  const args: string[] = [
    "-N",
    "-L",
    `127.0.0.1:${input.localPort}:${remoteHost}:${input.remotePort}`,
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
  ]

  if (input.knownHostsFile) {
    args.push("-o", `UserKnownHostsFile=${input.knownHostsFile}`)
  }
  if (input.sshPort !== undefined) {
    args.push("-p", String(input.sshPort))
  }
  if (input.identityFile) {
    args.push("-i", input.identityFile)
  }

  const target = input.sshUser ? `${input.sshUser}@${input.sshHost}` : input.sshHost
  args.push("--", target)
  return args
}

export function missingSshMessage(platform: string = process.platform): string {
  if (platform === "win32") {
    return (
      "SSH client ('ssh') was not found. On Windows, install the OpenSSH Client via " +
      "Settings > System > Optional features > OpenSSH Client, or run: " +
      "Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0"
    )
  }
  return "SSH client ('ssh') was not found in PATH. Install OpenSSH client (openssh-client) and try again."
}

export function classifySshStderr(stderr: string): DriverError {
  const text = stderr.trim() || "SSH tunnel failed"
  if (
    /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|No .* host key is known|Offending .* key/i.test(
      text,
    )
  ) {
    return createDriverError("tls", text)
  }
  if (/Permission denied|Authentication failed|Too many authentication failures/i.test(text)) {
    return createDriverError("auth", text)
  }
  if (
    /Could not resolve hostname|Connection refused|Connection timed out|Connection closed|Broken pipe|administratively prohibited|open failed|forwarding failed/i.test(
      text,
    )
  ) {
    return createDriverError("connection-lost", text)
  }
  return createDriverError("other", text)
}

export function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close((err) => {
        if (err) reject(err)
        else if (port > 0) resolve(port)
        else reject(new Error("Failed to allocate local port for SSH tunnel"))
      })
    })
  })
}

function createAskpassHelper(_secret: string): { scriptPath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "rowhound-askpass-"))
  if (process.platform === "win32") {
    // Use PowerShell to write the env var directly to stdout without cmd.exe metacharacter expansion
    const ps1Path = join(dir, "askpass.ps1")
    const cmdPath = join(dir, "askpass.cmd")
    writeFileSync(ps1Path, "[Console]::Out.Write($env:ROWHOUND_SSH_SECRET)\r\n", { mode: 0o700 })
    writeFileSync(
      cmdPath,
      `@powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${ps1Path}"\r\n`,
      { mode: 0o700 },
    )
    return {
      scriptPath: cmdPath,
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    }
  }
  const scriptPath = join(dir, "askpass.sh")
  writeFileSync(scriptPath, '#!/bin/sh\nprintf "%s\\n" "$ROWHOUND_SSH_SECRET"\n', { mode: 0o700 })
  chmodSync(scriptPath, 0o700)
  return {
    scriptPath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

function waitForPortOpen(port: number, timeoutMs: number, child: ChildProcess, getStderr: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    let settled = false

    const finishError = (err: DriverError) => {
      if (settled) return
      settled = true
      child.off("exit", onExit)
      child.off("error", onError)
      reject(err)
    }

    const finishOk = () => {
      if (settled) return
      settled = true
      child.off("exit", onExit)
      child.off("error", onError)
      resolve()
    }

    const onExit = (code: number | null) => {
      const stderr = getStderr()
      finishError(
        stderr
          ? classifySshStderr(stderr)
          : createDriverError("connection-lost", `SSH tunnel exited early with code ${String(code)}`),
      )
    }

    const onError = (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        finishError(createDriverError("other", missingSshMessage()))
      } else {
        finishError(createDriverError("connection-lost", err.message))
      }
    }

    child.once("exit", onExit)
    child.once("error", onError)

    const probe = () => {
      if (settled) return
      if (Date.now() > deadline) {
        finishError(
          createDriverError("connection-lost", getStderr() || "Timed out waiting for SSH tunnel"),
        )
        return
      }
      const sock = createConnection({ host: "127.0.0.1", port })
      sock.once("connect", () => {
        sock.destroy()
        finishOk()
      })
      sock.once("error", () => {
        sock.destroy()
        setTimeout(probe, 50)
      })
    }

    probe()
  })
}

export async function createSystemSshTunnel(params: CreateSshTunnelParams): Promise<SshTunnelHandle> {
  const localPort = await allocateFreePort()
  const args = buildSshArgs({
    sshHost: params.config.host,
    sshPort: params.config.port,
    sshUser: params.config.user,
    identityFile: params.config.identityFile,
    knownHostsFile: params.config.knownHostsFile,
    localPort,
    remoteHost: params.remoteHost,
    remotePort: params.remotePort,
  })

  const secret = params.secrets.passphrase || params.secrets.password
  const askpass = secret ? createAskpassHelper(secret) : null

  const env: NodeJS.ProcessEnv = { ...process.env }
  if (askpass && secret) {
    env.SSH_ASKPASS = askpass.scriptPath
    env.SSH_ASKPASS_REQUIRE = "force"
    env.ROWHOUND_SSH_SECRET = secret
    env.DISPLAY = env.DISPLAY || "rowhound:0"
  }

  let stderrBuf = ""
  let closedByCaller = false
  const child = spawn(params.config.sshBinary ?? "ssh", args, {
    env,
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  })

  child.stderr?.on("data", (chunk: Buffer) => {
    stderrBuf += chunk.toString("utf8")
  })

  try {
    await waitForPortOpen(
      localPort,
      params.config.connectTimeoutMs ?? 15_000,
      child,
      () => stderrBuf,
    )
  } catch (error) {
    closedByCaller = true
    child.kill()
    askpass?.cleanup()
    throw error
  }

  // Delete askpass helper once tunnel is established
  askpass?.cleanup()

  child.once("exit", (code) => {
    if (!closedByCaller) {
      params.onDrop(stderrBuf.trim() || `SSH tunnel exited unexpectedly (code ${String(code)})`)
    }
  })

  return {
    localHost: "127.0.0.1",
    localPort,
    async close(): Promise<void> {
      if (closedByCaller) return
      closedByCaller = true
      if (child.exitCode === null && !child.killed) {
        child.kill()
      }
    },
  }
}
