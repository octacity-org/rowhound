import { describe, expect, test } from "bun:test"
import {
  DriverConnection,
  buildSshArgs,
  classifySshStderr,
  missingSshMessage,
  serveDriver,
  type Driver,
  type SshTunnelHandle,
  type WorkerLike,
  type WorkerMessageTarget,
} from "../src/index.ts"

function createInMemoryWorker(driver: Driver): WorkerLike {
  let terminated = false
  const hostListeners = new Set<(event: { data: unknown }) => void>()
  const workerListeners = new Set<(event: { data: unknown }) => void>()

  const workerTarget: WorkerMessageTarget = {
    postMessage(message: unknown) {
      if (terminated) return
      queueMicrotask(() => {
        if (terminated) return
        for (const fn of hostListeners) fn({ data: message })
      })
    },
    addEventListener(type, listener) {
      if (type === "message") workerListeners.add(listener)
    },
    removeEventListener(type, listener) {
      if (type === "message") workerListeners.delete(listener)
    },
  }

  serveDriver(driver, workerTarget)

  return {
    postMessage(message: unknown) {
      if (terminated) return
      queueMicrotask(() => {
        if (terminated) return
        for (const fn of workerListeners) fn({ data: message })
      })
    },
    terminate() {
      terminated = true
      hostListeners.clear()
      workerListeners.clear()
    },
    addEventListener(type, listener) {
      if (type === "message") hostListeners.add(listener as (event: { data: unknown }) => void)
    },
    removeEventListener(type, listener) {
      if (type === "message") hostListeners.delete(listener as (event: { data: unknown }) => void)
    },
  }
}

describe("buildSshArgs", () => {
  test("builds ssh -N -L args with ExitOnForwardFailure, asking about unknown servers", () => {
    const args = buildSshArgs({
      sshHost: "bastion.example.com",
      sshPort: 2222,
      sshUser: "deploy",
      identityFile: "/home/u/.ssh/id_ed25519",
      localPort: 45123,
      remoteHost: "db.internal",
      remotePort: 5432,
    })

    expect(args).toContain("-N")
    expect(args).toContain("-L")
    expect(args).toContain("127.0.0.1:45123:db.internal:5432")
    expect(args).toContain("ExitOnForwardFailure=yes")
    expect(args).toContain("StrictHostKeyChecking=ask")
    // Readiness is read from this output, and a shared connection would not give it.
    expect(args).toContain("LogLevel=DEBUG1")
    expect(args).toContain("ControlMaster=no")
    expect(args).toContain("ControlPath=none")
    expect(args).toContain("-p")
    expect(args).toContain("2222")
    expect(args).toContain("-i")
    expect(args).toContain("/home/u/.ssh/id_ed25519")
    expect(args[args.length - 1]).toBe("deploy@bastion.example.com")
  })

  test("preserves ~/.ssh/config host aliases when port and user are omitted", () => {
    const args = buildSshArgs({
      sshHost: "prod-bastion",
      localPort: 50000,
      remoteHost: "10.0.0.5",
      remotePort: 5432,
    })

    expect(args).not.toContain("-p")
    expect(args).not.toContain("-i")
    expect(args[args.length - 1]).toBe("prod-bastion")
  })
})

describe("classifySshStderr and missingSshMessage", () => {
  test("classifies host key errors, auth errors, and forwarding failures", () => {
    expect(
      classifySshStderr("Host key verification failed."),
    ).toMatchObject({ kind: "tls" })

    expect(
      classifySshStderr("WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!"),
    ).toMatchObject({ kind: "tls" })

    expect(
      classifySshStderr("Permission denied (publickey,password)."),
    ).toMatchObject({ kind: "auth" })

    expect(
      classifySshStderr("channel 1: open failed: connect failed: Connection refused"),
    ).toMatchObject({ kind: "connection-lost" })
  })

  test("explains a changed server key and names the known_hosts line", () => {
    const error = classifySshStderr(
      [
        "@@@@@@@@@@@",
        "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @",
        "@@@@@@@@@@@",
        "Offending ED25519 key in /home/u/.ssh/known_hosts:12",
        "Host key verification failed.",
      ].join("\r\n"),
    )
    expect(error.kind).toBe("tls")
    expect(error.message).toContain("has changed")
    expect(error.message).toContain("/home/u/.ssh/known_hosts:12")
    expect(error.message).not.toContain("@@@")
  })

  test("provides Windows install instructions when ssh is missing on win32", () => {
    const msg = missingSshMessage("win32")
    expect(msg).toContain("OpenSSH Client")
    expect(msg).toContain("Optional features")
  })
})

describe("DriverConnection with SSH tunnel (#17)", () => {
  test("shares one tunnel across sessions, rewrites host/port, propagates drop, and restarts on reconnect", async () => {
    const observedConfigs: Record<string, string>[] = []
    const driver: Driver = {
      id: "pg-fake",
      displayName: "PG Fake",
      connectionFields: [],
      network: { hostField: "host", portField: "port" },
      dialect: { base: "postgres", quoteIdentifier: (n) => `"${n}"` },
      async connect(config) {
        observedConfigs.push({ ...config })
        return {
          introspect: {
            schemas: async () => ["public"],
            objects: async () => [],
            describe: async () => ({ columns: [], indexes: [], constraints: [] }),
          },
          execute() {
            return {
              columns: async () => [{ name: "ok", type: "int" }],
              fetch: async () => null,
              rowsAffected: async () => 0,
            }
          },
          close: async () => {},
        }
      },
    }

    let tunnelStartCount = 0
    let tunnelCloseCount = 0
    let currentDrop: ((reason: string) => void) | null = null
    const ports = [55101, 55102]

    const createTunnel = async (opts: {
      remoteHost: string
      remotePort: number
      onDrop: (reason: string) => void
    }): Promise<SshTunnelHandle> => {
      expect(opts.remoteHost).toBe("db.internal")
      expect(opts.remotePort).toBe(5432)
      const localPort = ports[tunnelStartCount] ?? 55199
      tunnelStartCount += 1
      currentDrop = opts.onDrop
      return {
        localHost: "127.0.0.1",
        localPort,
        async close() {
          tunnelCloseCount += 1
        },
      }
    }

    const lostEvents: string[] = []
    const conn = new DriverConnection({
      createWorker: () => createInMemoryWorker(driver),
      config: { host: "db.internal", port: "5432", database: "app" },
      secrets: {},
      network: driver.network,
      ssh: {
        config: { host: "bastion.example.com", user: "deploy" },
        secrets: {},
        createTunnel,
      },
      onConnectionLost: (_session, error) => {
        lostEvents.push(error.kind)
      },
    })

    // Multiple sessions + metadata share ONE tunnel
    const s1 = await conn.openSession()
    const s2 = await conn.openSession()
    await conn.metadata()

    expect(tunnelStartCount).toBe(1)
    expect(observedConfigs).toHaveLength(3)
    for (const cfg of observedConfigs) {
      expect(cfg.host).toBe("127.0.0.1")
      expect(cfg.port).toBe("55101")
    }

    // Tunnel drops -> open sessions report connection-lost
    currentDrop?.("ssh process exited with code 255")
    expect(lostEvents.length).toBeGreaterThanOrEqual(2)
    expect(lostEvents.every((k) => k === "connection-lost")).toBe(true)
    await expect(s1.execute("SELECT 1")).rejects.toMatchObject({ kind: "connection-lost" })
    await s1.close()
    await s2.close()

    // Opening a new session restarts the tunnel first on the new port
    const s3 = await conn.openSession()
    expect(tunnelStartCount).toBe(2)
    expect(observedConfigs[observedConfigs.length - 1]?.port).toBe("55102")
    await s3.close()

    await conn.close()
    expect(tunnelCloseCount).toBeGreaterThanOrEqual(1)
  })
})
