import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createSystemSshTunnel,
  type CreateSshTunnelParams,
  type SshPrompt,
  type SshTunnelHandle,
} from "../src/index.ts"

// Stands in for `ssh`: it asks through SSH_ASKPASS like OpenSSH does and logs what it got.
// The host name picks what happens.
const FAKE_SSH = `#!${process.execPath}
import { appendFileSync } from "node:fs"
const host = process.argv.at(-1)
const log = (entry) => appendFileSync(import.meta.path + ".log", JSON.stringify(entry) + "\\n")
const say = (line) => process.stderr.write(line + "\\r\\n")
const ask = (prompt, hint) => {
  const env = { ...process.env, ...(hint ? { SSH_ASKPASS_PROMPT: hint } : {}) }
  const helper = Bun.spawnSync([process.env.SSH_ASKPASS, prompt], { env, stderr: "inherit" })
  const answer = helper.exitCode === 0 ? helper.stdout.toString().replace(/\\r?\\n$/, "") : null
  log({ prompt, answer })
  return answer
}
const fail = (line) => {
  say(line)
  process.exit(255)
}
const ready = () => {
  say("debug1: Entering interactive session.")
  setInterval(() => {}, 1000)
}
const KEY_PROMPT = "Enter passphrase for key '/keys/id': "
const denied = "deploy@" + host + ": Permission denied (publickey,password)."
log({ pid: process.pid })
say("debug1: OpenSSH_9.9p2, LibreSSL 3.3.6")
say("Authenticated to nobody ([192.0.2.1]:22) using \\"none\\".")

if (host === "known") ready()
if (host === "unknown") {
  const question =
    "The authenticity of host 'unknown (192.0.2.1)' can't be established.\\n" +
    "ED25519 key fingerprint is SHA256:abc.\\n" +
    "Are you sure you want to continue connecting (yes/no/[fingerprint])? "
  if (ask(question) === "yes") ready()
  else fail("Host key verification failed.")
}
if (host === "password") {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (ask("deploy@password's password: ") === "right") ready()
    else if (attempt === 2) fail(denied)
    else {
      say("Permission denied, please try again.")
      continue
    }
    break
  }
}
if (host === "key-then-code") {
  ask(KEY_PROMPT)
  ask("(deploy@host) One-time password: ")
  ready()
}
if (host === "jump") {
  // A jump host's prompts come from a second ssh, started by the first.
  const inner = Bun.spawnSync(
    ["sh", "-c", '"$SSH_ASKPASS" "deploy@bastion\\'s password: "; exit $?'],
    { env: process.env },
  )
  log({ prompt: "jump", answer: inner.stdout.toString().trim() })
  ready()
}
if (host === "touch") {
  const helper = Bun.spawn([process.env.SSH_ASKPASS, "Confirm user presence for key"], {
    env: { ...process.env, SSH_ASKPASS_PROMPT: "none" },
  })
  await Bun.sleep(600)
  helper.kill()
  ready()
}
if (host === "add-key") {
  ask("Add key /keys/id (me) to agent?", "confirm")
  ready()
}
if (host === "dies-asking") {
  Bun.spawn([process.env.SSH_ASKPASS, "deploy@host's password: "], { env: process.env })
  await Bun.sleep(600)
  fail("Connection closed by 192.0.2.1 port 22")
}
if (host === "denied") fail(denied)
if (host === "silent") setInterval(() => {}, 1000)
if (host === "drops") {
  ready()
  setTimeout(() => fail("Connection to drops closed by remote host."), 200)
}
`

let dir: string
let sshBinary: string
let tunnel: SshTunnelHandle | null

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rowhound-fake-ssh-"))
  sshBinary = join(dir, "ssh.mjs")
  writeFileSync(sshBinary, FAKE_SSH)
  chmodSync(sshBinary, 0o755)
  tunnel = null
})

afterEach(async () => {
  await tunnel?.close()
  rmSync(dir, { recursive: true, force: true })
})

const log = (): Record<string, unknown>[] =>
  existsSync(`${sshBinary}.log`)
    ? readFileSync(`${sshBinary}.log`, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    : []
const answers = () => log().filter((entry) => "prompt" in entry).map((entry) => entry.answer)

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    try {
      process.kill(pid, 0)
    } catch {
      return true
    }
    await Bun.sleep(50)
  }
  return false
}

/** Opens a tunnel through the fake `ssh` and collects the prompts that reached the app. */
function open(
  host: string,
  answer: (prompt: SshPrompt) => string | null | Promise<string | null> = () => null,
  params: Partial<CreateSshTunnelParams> = {},
  connectTimeoutMs = 5000,
) {
  const prompts: SshPrompt[] = []
  const opening = createSystemSshTunnel(
    {
      config: { host, sshBinary, connectTimeoutMs },
      secrets: {},
      remoteHost: "db.internal",
      remotePort: 5432,
      onDrop: () => {},
      ...params,
    },
    {
      async onPrompt(prompt) {
        prompts.push(prompt)
        return answer(prompt)
      },
    },
  ).then((handle) => (tunnel = handle))
  return { opening, prompts }
}

describe.skipIf(process.platform === "win32")("SSH prompts (#17)", () => {
  test("is ready when ssh says the session started, without asking anything", async () => {
    const { opening, prompts } = open("known")
    expect((await opening).localPort).toBeGreaterThan(0)
    expect(prompts).toEqual([])
  })

  test("asks about an unknown server with its fingerprint", async () => {
    const { opening, prompts } = open("unknown", () => "yes")
    await opening
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.kind).toBe("host-key")
    expect(prompts[0]!.message).toContain("SHA256:abc")
    expect(answers()).toEqual(["yes"])
  })

  test("cancelling a prompt stops ssh and reports a cancellation", async () => {
    const { opening } = open("password", () => null)
    await expect(opening).rejects.toMatchObject({ kind: "cancelled" })
    expect(await gone(log()[0]!.pid as number)).toBe(true)
    // ssh would send an empty password for a cancelled one, so it must not live that long.
    expect(answers()).toEqual([])
  })

  test("answers the password prompt with the saved password, once", async () => {
    const saved = open("password", () => null, { secrets: { password: "right" } })
    await saved.opening
    expect(saved.prompts).toEqual([])
  })

  test("asks for the password after the server refused the saved one", async () => {
    const { opening, prompts } = open("password", () => "right", { secrets: { password: "old" } })
    await opening
    expect(prompts.map((prompt) => prompt.kind)).toEqual(["secret"])
    expect(answers()).toEqual(["old", "right"])
  })

  test("gives each saved secret only to its own prompt", async () => {
    const { opening, prompts } = open("key-then-code", () => "123456", {
      secrets: { password: "pw", passphrase: "key-pass" },
    })
    await opening
    expect(prompts.map((prompt) => prompt.message)).toEqual(["(deploy@host) One-time password:"])
    expect(answers()).toEqual(["key-pass", "123456"])
  })

  test("does not give the saved password to a jump host", async () => {
    const { opening, prompts } = open("jump", () => "jump-pw", { secrets: { password: "pw" } })
    await opening
    expect(prompts.map((prompt) => prompt.message)).toEqual(["deploy@bastion's password:"])
    expect(answers()).toEqual(["jump-pw"])
  })

  test("withdraws a notice when ssh no longer needs it", async () => {
    let withdrawn = false
    const { opening, prompts } = open(
      "touch",
      (prompt) =>
        new Promise((resolve) => {
          prompt.signal.addEventListener("abort", () => {
            withdrawn = true
            resolve(null)
          })
        }),
    )
    await opening
    expect(prompts[0]!.kind).toBe("notice")
    expect(withdrawn).toBe(true)
  })

  test("a no to a yes-or-no question reaches ssh, which goes on", async () => {
    const { opening, prompts } = open("add-key", () => "no")
    await opening
    expect(prompts[0]!.kind).toBe("confirm")
    expect(answers()).toEqual(["no"])
  })

  test("withdraws the prompt and reports why when ssh ends while asking", async () => {
    const { opening, prompts } = open("dies-asking", () => new Promise(() => {}))
    await expect(opening).rejects.toMatchObject({
      kind: "connection-lost",
      message: "Connection closed by 192.0.2.1 port 22",
    })
    expect(prompts[0]!.signal.aborted).toBe(true)
  })

  test("does not count the time that a prompt is open as connecting", async () => {
    const slow = async () => {
      await Bun.sleep(1500)
      return "yes"
    }
    await open("unknown", slow, {}, 1000).opening
  })

  test("gives up on an ssh that never gets ready", async () => {
    const { opening } = open("silent", undefined, {}, 500)
    await expect(opening).rejects.toMatchObject({ kind: "connection-lost" })
    expect(await gone(log()[0]!.pid as number)).toBe(true)
  })

  test("leaves ssh's debug lines out of errors", async () => {
    const { opening } = open("denied")
    await expect(opening).rejects.toMatchObject({
      kind: "auth",
      message: "deploy@denied: Permission denied (publickey,password).",
    })
  })

  test("reports a tunnel that drops", async () => {
    const reason = await new Promise<string>((resolve) => {
      void open("drops", undefined, { onDrop: resolve }).opening
    })
    expect(reason).toBe("Connection to drops closed by remote host.")
  })

  test("stops ssh when the program exits, also from a Worker", async () => {
    const worker = join(dir, "worker.ts")
    const ssh = join(import.meta.dir, "../src/index.ts")
    writeFileSync(
      worker,
      `import { createSystemSshTunnel } from ${JSON.stringify(ssh)}
await createSystemSshTunnel({
  config: { host: "known", sshBinary: ${JSON.stringify(sshBinary)} },
  secrets: {}, remoteHost: "db", remotePort: 5432, onDrop() {},
})
process.exit(0)`,
    )
    const main = join(dir, "main.ts")
    writeFileSync(
      main,
      `const worker = new Worker(${JSON.stringify(worker)})
worker.addEventListener("close", () => process.exit(0))`,
    )
    for (const entry of [worker, main]) {
      rmSync(`${sshBinary}.log`, { force: true })
      expect(await Bun.spawn([process.execPath, entry]).exited).toBe(0)
      expect(await gone(log()[0]!.pid as number)).toBe(true)
    }
  })
})
