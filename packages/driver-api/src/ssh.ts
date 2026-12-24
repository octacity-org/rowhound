import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { createServer } from "node:net"
import { join } from "node:path"
import { startAskpassServer, type AskpassRequest, type SshPromptHandler } from "./askpass-server.ts"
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
  /** How long `ssh` may take in ms, not counting open prompts (default 15000) */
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
    "StrictHostKeyChecking=ask",
    // A shared connection would outlive this one, and hides whether the forward works.
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    // Without it `ssh` does not say when it is ready.
    "-o",
    "LogLevel=DEBUG1",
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

/** Leaves out the lines that `ssh` writes only because of `LogLevel=DEBUG1`. */
function withoutDebugLines(stderr: string): string {
  const debugLine = /^(debug\d: |OpenSSH_|Authenticated to |Transferred: |Bytes per second: )/
  return stderr
    .split(/\r?\n/)
    .filter((line) => !debugLine.test(line))
    .join("\n")
    .trim()
}

export function classifySshStderr(stderr: string): DriverError {
  const text = withoutDebugLines(stderr) || "SSH tunnel failed"
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(text)) {
    const saved = /^Offending .* key in (.+)$/m.exec(text)?.[1]
    return createDriverError(
      "tls",
      "The SSH server's key has changed since it was saved, so Rowhound did not connect. " +
        "The server may have been reinstalled, or someone may be intercepting the connection. " +
        "If you know why the key changed, remove the old one from " +
        `${saved ?? "your known_hosts file"} and connect again.`,
    )
  }
  if (
    /Host key verification failed|No .* host key is known|Offending .* key/i.test(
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

/** How much of the end of `ssh`'s output to keep, in characters. */
const MAX_STDERR = 16_384

/** The tunnels' `ssh` processes. They would keep running after Rowhound quits. */
const running = new Set<ChildProcess>()

function stopRunning() {
  for (const child of running) child.kill()
}

function keepUntilExit(child: ChildProcess) {
  // Before other listeners, because Solo's ends the process.
  if (!process.listeners("exit").includes(stopRunning)) {
    process.prependListener("exit", stopRunning)
  }
  running.add(child)
  child.once("exit", () => running.delete(child))
}

/**
 * Calls back when `ssh` ended and its last output arrived. A program that `ssh` started can keep
 * the output open, so this waits only shortly for it.
 */
function onEnd(child: ChildProcess, callback: (code: number | null) => void) {
  let called = false
  const finish = () => {
    if (called) return
    called = true
    callback(child.exitCode)
  }
  child.once("close", finish)
  child.once("exit", () => setTimeout(finish, 500))
}

/** Windows only: says so when the agent that could have held the key is not running. */
function windowsAgentNote(): string {
  const { stdout } = spawnSync("sc", ["query", "ssh-agent"], { encoding: "utf8", windowsHide: true })
  return stdout?.includes("RUNNING")
    ? ""
    : "\nThe Windows service \"OpenSSH Authentication Agent\" is not running, so keys added to it were not used."
}

/** Answers from the saved secrets, each at most once, so a refused one is not sent again. */
function savedAnswers(secrets: SshTunnelSecrets) {
  const used = new Set<string>()
  return (request: AskpassRequest, mainSshPid: number | undefined): string | undefined => {
    let id: string | undefined
    let secret: string | undefined
    if (/^Enter passphrase for /i.test(request.message)) {
      id = request.message
      secret = secrets.passphrase
    } else if (
      // A jump host must not get the password of the server behind it.
      request.sshPid === mainSshPid &&
      /(^|\) )password:$|'s password:$/i.test(request.message)
    ) {
      id = "password"
      secret = secrets.password
    }
    if (request.kind !== "secret" || !id || !secret || used.has(id)) return undefined
    used.add(id)
    return secret
  }
}

export interface SshTunnelPromptOptions {
  /** Answers what the saved secrets do not. Without it such a question ends the attempt. */
  onPrompt?: SshPromptHandler
  /** The command that runs `askpass.ts` (defaults to running it with this Bun). */
  askpassCommand?: readonly string[]
}

/** Starts the system's `ssh` as a tunnel and resolves once it forwards the port. */
export async function createSystemSshTunnel(
  params: CreateSshTunnelParams,
  options: SshTunnelPromptOptions = {},
): Promise<SshTunnelHandle> {
  const { config } = params
  const localPort = await allocateFreePort()
  const args = buildSshArgs({
    sshHost: config.host,
    sshPort: config.port,
    sshUser: config.user,
    identityFile: config.identityFile,
    knownHostsFile: config.knownHostsFile,
    localPort,
    remoteHost: params.remoteHost,
    remotePort: params.remotePort,
  })

  let child: ChildProcess | undefined
  let settled = false
  let opened = false
  let openPrompts = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let resolveReady!: () => void
  let rejectReady!: (error: DriverError) => void
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  ready.catch(() => undefined)

  function settle(error?: DriverError) {
    if (settled) return
    settled = true
    clearTimeout(timer)
    opened = !error
    if (!error) return resolveReady()
    child?.kill()
    rejectReady(error)
  }

  /** Allows `ssh` its time again, unless it waits for the user. */
  function restartTimer() {
    clearTimeout(timer)
    if (settled || openPrompts > 0) return
    timer = setTimeout(() => {
      const output = withoutDebugLines(stderr)
      settle(createDriverError("connection-lost", output || "Timed out waiting for SSH tunnel"))
    }, config.connectTimeoutMs ?? 15_000)
  }

  const savedAnswer = savedAnswers(params.secrets)
  const askpass = await startAskpassServer(
    options.askpassCommand ?? [process.execPath, join(import.meta.dirname, "askpass.ts")],
    async (request) => {
      const saved = savedAnswer(request, child?.pid)
      if (saved !== undefined) return saved
      if (!options.onPrompt) {
        settle(createDriverError("auth", `SSH needs an answer: ${request.message}`))
        return null
      }
      openPrompts += 1
      restartTimer()
      try {
        const { kind, message, signal } = request
        const answer = await options.onPrompt({ kind, message, signal })
        // Ends `ssh` before its helper: it would send an empty password for a cancelled one.
        if (answer === null && !signal.aborted) {
          settle(createDriverError("cancelled", "SSH connection cancelled"))
        }
        return answer
      } finally {
        openPrompts -= 1
        restartTimer()
      }
    },
  )

  let stderr = ""
  let closedByCaller = false
  try {
    child = spawn(config.sshBinary ?? "ssh", args, {
      env: { ...process.env, ...askpass.env },
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    })
    keepUntilExit(child)
    child.once("error", (error: NodeJS.ErrnoException) => {
      settle(
        error.code === "ENOENT"
          ? createDriverError("other", missingSshMessage())
          : createDriverError("connection-lost", error.message),
      )
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      // An open tunnel can run for days, and only its last words matter.
      stderr = (stderr + chunk.toString("utf8")).slice(-MAX_STDERR)
      // With ExitOnForwardFailure, `ssh` gets here only once it listens on the local port.
      const [, afterReady] = settled ? [] : stderr.split(/^debug1: Entering interactive session\./m)
      if (afterReady === undefined) return
      stderr = afterReady
      settle()
    })
    // Its helper waits for an answer that nobody needs now, and keeps the output open.
    child.once("exit", () => askpass.close())
    onEnd(child, (code) => {
      if (opened && !closedByCaller) {
        params.onDrop(
          withoutDebugLines(stderr) || `SSH tunnel exited unexpectedly (code ${String(code)})`,
        )
      }
      if (settled) return
      const error = withoutDebugLines(stderr)
        ? classifySshStderr(stderr)
        : createDriverError("connection-lost", `SSH tunnel exited early with code ${String(code)}`)
      if (process.platform === "win32" && error.kind === "auth") error.message += windowsAgentNote()
      settle(error)
    })
    restartTimer()
    await ready
  } finally {
    // Withdraws a prompt that is still open.
    askpass.close()
  }

  const ssh = child

  return {
    localHost: "127.0.0.1",
    localPort,
    async close(): Promise<void> {
      if (closedByCaller) return
      closedByCaller = true
      if (ssh.exitCode === null && !ssh.killed) ssh.kill()
    },
  }
}
