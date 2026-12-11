import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { classifySshStderr, createDriverError, type Driver, type WorkerLike } from "@rowhound/driver-api"
import { postgresDriver } from "@rowhound/driver-postgres"
import { sqliteDriver } from "@rowhound/driver-sqlite"
import {
  CONNECTIONS_SCHEMA_VERSION,
  createConnectionStore,
  extractSshTunnelSecrets,
  secretUrl,
  type CredentialVault,
  type SavedConnection,
} from "../src/connections/store.ts"
import {
  classifyConnectionError,
  connectionFromDatabaseFile,
  openDatabaseFilesDialog,
  testConnection,
} from "../src/connections/connection-test.ts"
import {
  buildConnectionFormModel,
  validateConnectionForm,
} from "../src/connections/form.ts"

const sqliteWorkerUrl = new URL("../../driver-sqlite/src/worker.ts", import.meta.url).href
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rowhound-conn-mgr-"))
  tempDirs.push(dir)
  return dir
}

function createMemoryVault(): {
  vault: CredentialVault
  entries: Map<string, { username: string; secret: string }>
} {
  const entries = new Map<string, { username: string; secret: string }>()
  return {
    entries,
    vault: {
      async write(url, username, secret) {
        const str = typeof secret === "string" ? secret : new TextDecoder().decode(secret)
        entries.set(url, { username, secret: str })
      },
      async read(url) {
        return entries.get(url) ?? null
      },
      async delete(url) {
        return entries.delete(url)
      },
    },
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        rmSync(dir, { recursive: true, force: true })
        break
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 30))
      }
    }
  }
})

describe("Connection manager (#19)", () => {
  test("generates dynamic form fields from driver.connectionFields and enables SSH tab only when driver.network is set", () => {
    const pgForm = buildConnectionFormModel(postgresDriver)
    expect(pgForm.fields.map((f) => f.name)).toEqual(
      postgresDriver.connectionFields.map((f) => f.name),
    )
    expect(pgForm.supportsSsh).toBe(true)
    expect(pgForm.tabs).toEqual(["General", "SSH", "Options"])

    const sqliteForm = buildConnectionFormModel(sqliteDriver)
    expect(sqliteForm.fields.map((f) => f.name)).toEqual(
      sqliteDriver.connectionFields.map((f) => f.name),
    )
    expect(sqliteForm.supportsSsh).toBe(false)
    expect(sqliteForm.tabs).toEqual(["General", "Options"])

    const errors = validateConnectionForm(sqliteDriver, { name: "", config: {} })
    expect(errors.length).toBeGreaterThanOrEqual(2)
  })

  test("persists connections.json atomically with SshTunnelConfig shape, strips secrets from disk, and stores secrets in vault", async () => {
    const dir = makeTempDir()
    const { vault, entries } = createMemoryVault()
    const store = createConnectionStore({ configDir: dir, vault })

    const conn: SavedConnection = {
      id: "prod-pg",
      name: "Production",
      driverId: "postgres",
      config: {
        host: "db.example.com",
        port: "5432",
        database: "app",
        user: "readonly",
        password: "should-be-stripped-from-json",
      },
      ssh: {
        enabled: true,
        host: "bastion.example.com",
        port: 22,
        user: "ops",
        identityFile: "~/.ssh/id_ed25519",
      },
      colour: "red",
      label: "PROD",
      readOnly: true,
      confirmWrites: true,
    }

    await store.saveConnection(
      conn,
      { password: "db-secret-value", sshPassphrase: "key-passphrase", sshPassword: "ssh-pw" },
      postgresDriver.secretFields ?? [],
    )

    // Atomic write leaves no stray .tmp files behind
    expect(readdirSync(dir)).toEqual(["connections.json"])

    const diskPath = join(dir, "connections.json")
    const raw = JSON.parse(readFileSync(diskPath, "utf8")) as {
      version: number
      connections: SavedConnection[]
    }
    expect(raw.version).toBe(CONNECTIONS_SCHEMA_VERSION)
    expect(raw.connections).toHaveLength(1)
    expect(raw.connections[0]?.config.password).toBeUndefined()
    expect(raw.connections[0]?.ssh?.user).toBe("ops")
    expect(raw.connections[0]?.ssh?.identityFile).toBe("~/.ssh/id_ed25519")
    expect(raw.connections[0]?.colour).toBe("red")
    expect(raw.connections[0]?.label).toBe("PROD")
    expect(raw.connections[0]?.readOnly).toBe(true)
    expect(raw.connections[0]?.confirmWrites).toBe(true)

    expect(entries.get(secretUrl("prod-pg", "password"))?.secret).toBe("db-secret-value")
    expect(entries.get(secretUrl("prod-pg", "sshPassphrase"))?.secret).toBe("key-passphrase")

    const loadedSecrets = await store.loadSecrets("prod-pg", [
      "password",
      "sshPassphrase",
      "sshPassword",
    ])
    expect(extractSshTunnelSecrets(loadedSecrets)).toEqual({
      password: "ssh-pw",
      passphrase: "key-passphrase",
    })

    // Clearing a secret deletes it from the vault
    await store.saveConnection(conn, { password: "" }, postgresDriver.secretFields ?? [])
    expect(entries.has(secretUrl("prod-pg", "password"))).toBe(false)

    // Deleting the connection removes it from disk and vault
    await store.deleteConnection("prod-pg", ["password", "sshPassphrase", "sshPassword"])
    expect(await store.load()).toEqual([])
    expect(entries.size).toBe(0)
  })

  test("migrates older connections.json on start after writing a backup copy", async () => {
    const dir = makeTempDir()
    const { vault } = createMemoryVault()
    const diskPath = join(dir, "connections.json")

    const legacy = {
      version: 0,
      connections: [
        {
          id: "legacy-1",
          name: "Old SQLite",
          driverId: "sqlite",
          config: { path: "/tmp/old.sqlite" },
        },
      ],
    }
    writeFileSync(diskPath, JSON.stringify(legacy, null, 2), "utf8")

    const store = createConnectionStore({ configDir: dir, vault })
    const migrated = await store.load()

    expect(migrated).toHaveLength(1)
    expect(migrated[0]?.id).toBe("legacy-1")
    expect(migrated[0]?.readOnly).toBe(false)
    expect(migrated[0]?.confirmWrites).toBe(false)

    const backupPath = join(dir, "connections.v0.backup.json")
    expect(existsSync(backupPath)).toBe(true)
    expect(JSON.parse(readFileSync(backupPath, "utf8"))).toEqual(legacy)

    const updated = JSON.parse(readFileSync(diskPath, "utf8")) as { version: number }
    expect(updated.version).toBe(CONNECTIONS_SCHEMA_VERSION)
  })

  test("testConnection runs through DriverConnection Worker and classifies SSH, TCP/socket, TLS, auth, and post-login errors", async () => {
    // 1. Real DriverConnection + SQLite Worker test
    const dir = makeTempDir()
    const dbPath = join(dir, "live.sqlite")
    const session = await sqliteDriver.connect({ path: dbPath }, {}, { readOnly: false })
    await session.close()

    const workerOk = await testConnection({
      driver: sqliteDriver,
      config: { path: dbPath },
      secrets: {},
      createWorker: () => new Worker(sqliteWorkerUrl),
    })
    expect(workerOk.ok).toBe(true)

    // 2. Step classification including post-login errors (e.g. 3D000 nonexistent database)
    expect(classifyConnectionError(createDriverError("auth", "bad password"), false)).toBe(
      "authentication",
    )
    expect(classifyConnectionError(createDriverError("tls", "self-signed cert"), false)).toBe(
      "TLS",
    )
    expect(
      classifyConnectionError(createDriverError("connection-lost", "ECONNREFUSED"), false),
    ).toBe("TCP or socket")
    expect(
      classifyConnectionError(
        createDriverError("other", 'database "missing_db" does not exist (3D000)'),
        false,
      ),
    ).toBeUndefined()

    const failingDriver = (
      kind: "auth" | "tls" | "connection-lost" | "other",
      msg: string,
    ): Driver => ({
      id: "mock-pg",
      displayName: "Mock PG",
      connectionFields: [],
      network: { hostField: "host", portField: "port" },
      dialect: postgresDriver.dialect,
      async connect() {
        throw createDriverError(kind, msg)
      },
    })

    // SSH login rejection through DriverConnection (e.g. OpenSSH Permission denied) must report step "SSH", not "authentication"
    const sshAuthFail = await testConnection({
      driver: postgresDriver,
      config: { host: "db.internal", port: "5432" },
      secrets: {},
      ssh: { enabled: true, host: "bastion.example.com", port: 22, user: "ubuntu" },
      createWorker: () =>
        ({
          onmessage: null,
          onerror: null,
          postMessage() {},
          terminate() {},
        }) as unknown as WorkerLike,
      createSshTunnel: async () => {
        throw classifySshStderr(
          "ubuntu@bastion.example.com: Permission denied (publickey,password).",
        )
      },
    })
    expect(sshAuthFail.ok).toBe(false)
    if (!sshAuthFail.ok) {
      expect(sshAuthFail.step).toBe("SSH")
      expect(sshAuthFail.message).toContain("Permission denied")
    }

    // SSH failure step (fallback path)
    const sshFail = await testConnection({
      driver: failingDriver("connection-lost", "unreachable"),
      config: { host: "db.internal", port: "5432" },
      secrets: {},
      ssh: { enabled: true, host: "bastion", port: 22, user: "ops" },
      createSshTunnel: async () => {
        throw new Error("Host key verification failed")
      },
    })
    expect(sshFail.ok).toBe(false)
    if (!sshFail.ok) {
      expect(sshFail.step).toBe("SSH")
      expect(sshFail.message).toContain("Host key")
    }

    // Post-login error leaves step undefined so driver message is shown directly
    const postLoginFail = await testConnection({
      driver: failingDriver("other", 'database "nonexistent" does not exist'),
      config: { host: "db.example.com", port: "5432" },
      secrets: {},
    })
    expect(postLoginFail.ok).toBe(false)
    if (!postLoginFail.ok) {
      expect(postLoginFail.step).toBeUndefined()
      expect(postLoginFail.message).toContain("nonexistent")
    }

    // Success through SSH tunnel closes both session and tunnel
    let sessionClosed = false
    let tunnelClosed = false
    let seenHost = ""
    let seenPort = ""
    const okDriver: Driver = {
      id: "mock-pg",
      displayName: "Mock PG",
      connectionFields: [],
      network: { hostField: "host", portField: "port" },
      dialect: postgresDriver.dialect,
      async connect(cfg) {
        seenHost = cfg.host ?? ""
        seenPort = cfg.port ?? ""
        return {
          introspect: {
            schemas: async () => [],
            objects: async () => [],
            describe: async () => ({ columns: [], indexes: [], constraints: [] }),
          },
          execute() {
            throw new Error("not used")
          },
          async close() {
            sessionClosed = true
          },
        }
      },
    }
    const ok = await testConnection({
      driver: okDriver,
      config: { host: "db.internal", port: "5432" },
      secrets: { sshPassphrase: "secret" },
      ssh: { enabled: true, host: "bastion", port: 22, user: "ops" },
      createSshTunnel: async (params) => {
        expect(params.secrets.passphrase).toBe("secret")
        expect(params.config.user).toBe("ops")
        return {
          localHost: "127.0.0.1",
          localPort: 54321,
          async close() {
            tunnelClosed = true
          },
        }
      },
    })
    expect(ok.ok).toBe(true)
    expect(seenHost).toBe("127.0.0.1")
    expect(seenPort).toBe("54321")
    expect(sessionClosed).toBe(true)
    expect(tunnelClosed).toBe(true)
  })

  test("maps .sqlite, .db, and .zova files from file dialog and file drop to connection drafts", async () => {
    const sqliteDraft = connectionFromDatabaseFile("/tmp/app.sqlite")
    expect(sqliteDraft?.driverId).toBe("sqlite")
    expect(sqliteDraft?.name).toBe("app.sqlite")
    expect(sqliteDraft?.config.path).toBe("/tmp/app.sqlite")
    expect(sqliteDraft?.readOnly).toBe(false)

    const dbDraft = connectionFromDatabaseFile("C:\\data\\analytics.db")
    expect(dbDraft?.driverId).toBe("sqlite")
    expect(dbDraft?.name).toBe("analytics.db")

    const zovaDraft = connectionFromDatabaseFile("/tmp/embeddings.zova")
    expect(zovaDraft?.driverId).toBe("zova")
    expect(zovaDraft?.name).toBe("embeddings.zova")
    expect(zovaDraft?.readOnly).toBe(true)

    expect(connectionFromDatabaseFile("/tmp/readme.txt")).toBeNull()

    const opened = await openDatabaseFilesDialog(async () => [
      "/tmp/a.sqlite",
      "/tmp/ignore.csv",
      "/tmp/b.zova",
    ])
    expect(opened.map((c) => `${c.driverId}:${c.name}`)).toEqual([
      "sqlite:a.sqlite",
      "zova:b.zova",
    ])

    const cancelled = await openDatabaseFilesDialog(async () => null)
    expect(cancelled).toEqual([])
  })
})
