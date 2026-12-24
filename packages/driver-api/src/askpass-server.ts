import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** One question from `ssh`. */
export interface SshPrompt {
  /**
   * - `host-key`: whether to trust an unknown server. "yes" saves its key in `known_hosts`.
   * - `confirm`: another question, answered with "yes" or "no".
   * - `notice`: needs no answer, such as a request to touch a security key.
   * - `secret`: a password, passphrase or one-time code.
   */
  kind: "host-key" | "confirm" | "notice" | "secret"
  message: string
  /** Aborted when `ssh` stops waiting for the answer. */
  signal: AbortSignal
}

/** Resolves to the answer, or to `null` to cancel the connection. */
export type SshPromptHandler = (prompt: SshPrompt) => Promise<string | null>

export interface AskpassRequest extends SshPrompt {
  /** The `ssh` that asks. A jump host has its own `ssh`, started by the first one. */
  sshPid: number
}

export interface AskpassServer {
  /** What `ssh` needs in its environment to ask through this server. */
  readonly env: Record<string, string>
  /** Withdraws the open questions. Safe to call twice. */
  close(): void
}

function promptKind(message: string, hint: string | undefined): SshPrompt["kind"] {
  if (hint === "none") return "notice"
  if (hint === "confirm") return "confirm"
  return /\(yes\/no|type 'yes'/.test(message) ? "host-key" : "secret"
}

/** `SSH_ASKPASS` takes one program without arguments, so a command with some needs a script. */
function askpassProgram(command: readonly string[], dir: string): string {
  if (command.length === 1) return command[0]!
  if (process.platform === "win32") {
    // cmd.exe drops what follows the first line of a question. Only development runs use this.
    const script = join(dir, "askpass.cmd")
    writeFileSync(script, `@${command.map((part) => `"${part}"`).join(" ")} %*\r\n`)
    return script
  }
  const script = join(dir, "askpass.sh")
  const quoted = command.map((part) => `'${part.replaceAll("'", "'\\''")}'`).join(" ")
  // `exec` keeps `ssh` as the helper's parent process.
  writeFileSync(script, `#!/bin/sh\nexec ${quoted} "$@"\n`, { mode: 0o700 })
  return script
}

/**
 * Listens for the questions that `ssh` asks through `command`, which runs `askpass.ts`.
 * `onRequest` resolves to the answer; `null` gives none.
 */
export async function startAskpassServer(
  command: readonly string[],
  onRequest: (request: AskpassRequest) => Promise<string | null>,
): Promise<AskpassServer> {
  // Only this user can open the folder, and so the socket in it.
  const dir = mkdtempSync(join(tmpdir(), "rowhound-ssh-"))
  const token = randomUUID()
  const address =
    process.platform === "win32" ? `\\\\.\\pipe\\rowhound-${randomUUID()}` : join(dir, "askpass")
  const open = new Set<() => void>()

  const server = createServer((socket) => {
    const waiting = new AbortController()
    const stop = () => {
      waiting.abort()
      socket.destroy()
    }
    open.add(stop)
    let received = ""
    socket.setEncoding("utf8")
    socket.on("error", stop)
    socket.on("close", () => {
      open.delete(stop)
      waiting.abort()
    })
    socket.on("data", async (data) => {
      const complete = received.includes("\n")
      received += data
      if (complete || !received.includes("\n")) return
      try {
        const request = JSON.parse(received)
        if (request.token !== token) return stop()
        const message = String(request.message).trim()
        const answer = await onRequest({
          kind: promptKind(message, request.hint),
          message,
          sshPid: request.sshPid,
          signal: waiting.signal,
        })
        if (!socket.destroyed) socket.end(JSON.stringify({ answer }))
      } catch {
        stop()
      }
    })
  })

  const close = () => {
    server.close()
    for (const stop of [...open]) stop()
    rmSync(dir, { recursive: true, force: true })
  }

  try {
    const program = askpassProgram(command, dir)
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(address, resolve)
    })
    return {
      env: {
        SSH_ASKPASS: program,
        // Asks this way even when Rowhound was started from a terminal.
        SSH_ASKPASS_REQUIRE: "force",
        // OpenSSH before 8.4 does not know SSH_ASKPASS_REQUIRE and wants a display instead.
        DISPLAY: process.env.DISPLAY || "rowhound:0",
        ROWHOUND_ASKPASS: address,
        ROWHOUND_ASKPASS_TOKEN: token,
      },
      close,
    }
  } catch (error) {
    close()
    throw error
  }
}
