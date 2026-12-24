import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createSystemSshTunnel,
  runDriverConformance,
  type ConformanceFixture,
  type Session,
  type SshPrompt,
} from "@rowhound/driver-api"
import {
  buildPostgresOptions,
  createPgQueryHandle,
  createPgSession,
  mapPostgresError,
  parsePostgresUrl,
  postgresDriver,
} from "../src/index.ts"

describe("postgresDriver metadata & dialect", () => {
  test("declares network, secretFields, connectionFields, and postgres dialect", () => {
    expect(postgresDriver.id).toBe("postgres")
    expect(postgresDriver.network).toEqual({ hostField: "host", portField: "port" })
    expect(postgresDriver.secretFields).toContain("password")
    expect(postgresDriver.secretFields).toContain("sslkeypassphrase")
    expect(postgresDriver.dialect.base).toBe("postgres")
    expect(postgresDriver.dialect.dollarQuotedStrings).toBe(true)
    expect(postgresDriver.dialect.quoteIdentifier('my "table"')).toBe('"my ""table"""')
  })
})

describe("parsePostgresUrl", () => {
  test("parses postgres:// and postgresql:// URLs with credentials and libpq query params", () => {
    const parsed = parsePostgresUrl(
      "postgresql://alice:p%40ss%3Aword@db.example.com:5433/mydb?sslmode=verify-full&sslrootcert=/etc/ca.pem&sslcert=/etc/client.crt&sslkey=/etc/client.key&connect_timeout=15&statement_timeout=30000&application_name=CustomApp",
    )
    expect(parsed.config).toMatchObject({
      host: "db.example.com",
      port: "5433",
      user: "alice",
      database: "mydb",
      sslmode: "verify-full",
      sslrootcert: "/etc/ca.pem",
      sslcert: "/etc/client.crt",
      sslkey: "/etc/client.key",
      connectTimeout: "15",
      statementTimeout: "30000",
      applicationName: "CustomApp",
    })
    expect(parsed.secrets).toEqual({ password: "p@ss:word" })
  })

  test("parses Unix socket directory from host query parameter", () => {
    const parsed = parsePostgresUrl("postgres:///mydb?host=/var/run/postgresql&user=postgres")
    expect(parsed.config.socketDir).toBe("/var/run/postgresql")
    expect(parsed.config.database).toBe("mydb")
    expect(parsed.config.user).toBe("postgres")
  })

  test("rejects non-postgres URL schemes", () => {
    expect(() => parsePostgresUrl("mysql://localhost/db")).toThrow()
  })
})

describe("buildPostgresOptions", () => {
  test("configures application_name, readOnly, timeouts, keepAlive, and noPreparedStatements", () => {
    const opts = buildPostgresOptions(
      {
        host: "db.internal",
        port: "5432",
        database: "app",
        user: "reader",
        connectTimeout: "10",
        keepAlive: "30",
        statementTimeout: "5000",
        noPreparedStatements: "true",
        sslmode: "require",
      },
      { password: "secret" },
      { readOnly: true },
    )

    expect(opts.host).toBe("db.internal")
    expect(opts.port).toBe(5432)
    expect(opts.database).toBe("app")
    expect(opts.user).toBe("reader")
    expect(opts.password).toBe("secret")
    expect(opts.max).toBe(1)
    expect(opts.prepare).toBe(false)
    expect(opts.connect_timeout).toBe(10)
    expect(opts.keep_alive).toBe(30)
    expect(opts.ssl).toBe("require")
    expect(opts.connection).toMatchObject({
      application_name: "Rowhound",
      default_transaction_read_only: true,
      statement_timeout: 5000,
    })
  })

  test("maps verify-ca to TLS options verifying CA without hostname check", () => {
    const opts = buildPostgresOptions(
      { host: "localhost", port: "5432", sslmode: "verify-ca" },
      {},
      { readOnly: false },
    )
    expect(typeof opts.ssl).toBe("object")
    const tls = opts.ssl as { rejectUnauthorized?: boolean; checkServerIdentity?: () => undefined }
    expect(tls.rejectUnauthorized).toBe(true)
    expect(typeof tls.checkServerIdentity).toBe("function")
    expect(tls.checkServerIdentity?.()).toBeUndefined()
  })

  test("uses the socket file inside socketDir", () => {
    const path = (config: Record<string, string>) => buildPostgresOptions(config, {}, { readOnly: false }).path
    expect(path({ socketDir: "/var/run/postgresql" })).toBe("/var/run/postgresql/.s.PGSQL.5432")
    expect(path({ socketDir: "/tmp/", port: "5433" })).toBe("/tmp/.s.PGSQL.5433")
  })
})

describe("mapPostgresError", () => {
  test("maps PostgreSQL SQLSTATE codes and transport errors to DriverError kinds", () => {
    expect(mapPostgresError({ code: "28P01", message: "password auth failed" })).toEqual({
      kind: "auth",
      message: "password auth failed",
    })
    expect(
      mapPostgresError({ code: "42601", message: "syntax error at or near", position: "12" }),
    ).toEqual({
      kind: "syntax",
      message: "syntax error at or near",
      position: 12,
    })
    expect(mapPostgresError({ code: "57014", message: "canceling statement" })).toEqual({
      kind: "cancelled",
      message: "canceling statement",
    })
    expect(mapPostgresError({ code: "55P03", message: "could not obtain lock" })).toEqual({
      kind: "busy",
      message: "could not obtain lock",
    })
    expect(mapPostgresError({ code: "08006", message: "connection failure" })).toEqual({
      kind: "connection-lost",
      message: "connection failure",
    })
    expect(mapPostgresError({ code: "SELF_SIGNED_CERT_IN_CHAIN", message: "self-signed" })).toEqual(
      {
        kind: "tls",
        message: "self-signed",
      },
    )
  })
})

describe("createPgQueryHandle concurrency and early cancel", () => {
  test("memoizes startIfNeeded so concurrent columns(), rowsAffected(), and fetch() send the query only once", async () => {
    let unsafeCalls = 0
    const fakeReserved = {
      unsafe() {
        unsafeCalls += 1
        return {
          values() {
            return {
              cancel: async () => {},
              cursor() {
                let yielded = false
                return {
                  [Symbol.asyncIterator]() {
                    return {
                      async next() {
                        await new Promise((r) => setTimeout(r, 15))
                        if (yielded) return { done: true, value: undefined }
                        yielded = true
                        const batch = [[1]] as unknown[][] & {
                          columns?: Array<{ name: string; type: number }>
                          count?: number
                          state?: { status: string }
                        }
                        batch.columns = [{ name: "id", type: 23 }]
                        batch.count = 1
                        batch.state = { status: "I" }
                        return { done: false, value: batch }
                      },
                    }
                  },
                }
              },
            }
          },
        }
      },
    }

    const handle = createPgQueryHandle(fakeReserved as never, "INSERT INTO t VALUES (1) RETURNING id", [], () => {})
    const [cols, affected, rows] = await Promise.all([
      handle.columns(),
      handle.rowsAffected(),
      handle.fetch(10),
    ])

    expect(unsafeCalls).toBe(1)
    expect(cols).toEqual([{ name: "id", type: "23" }])
    expect(affected).toBe(1)
    expect(rows).toEqual([[{ kind: "integer", value: 1 }]])
  })

  test("early cancel before start prevents the query from running and rejects with cancelled", async () => {
    let unsafeCalls = 0
    const fakeReserved = {
      unsafe() {
        unsafeCalls += 1
        throw new Error("should not be called")
      },
    }

    const handle = createPgQueryHandle(fakeReserved as never, "DELETE FROM t", [], () => {})
    await handle._cancel()

    await expect(handle.columns()).rejects.toMatchObject({ kind: "cancelled" })
    await expect(handle.fetch(10)).rejects.toMatchObject({ kind: "cancelled" })
    expect(unsafeCalls).toBe(0)
  })

  test("reads live ReadyForQuery transaction status from postgres@4.2.0 query.connection.status through createPgSession", async () => {
    const connRef = { status: "I" }
    const fakeReserved = {
      unsafe(sqlText: string) {
        return {
          values() {
            const q = {
              connection: connRef,
              cancel: async () => {},
              cursor() {
                return {
                  [Symbol.asyncIterator]() {
                    return {
                      async next() {
                        if (sqlText === "BEGIN") {
                          connRef.status = "T"
                          return { done: true, value: undefined }
                        }
                        if (sqlText === "SELECT 1 / 0") {
                          connRef.status = "E"
                          throw { code: "22012", message: "division by zero" }
                        }
                        if (sqlText === "SELECT pg_sleep(10)") {
                          // Server-cancelled statement (57014) inside a transaction aborts it in PostgreSQL
                          connRef.status = "E"
                          throw { code: "57014", message: "canceling statement due to user request" }
                        }
                        if (sqlText === "ROLLBACK") {
                          connRef.status = "I"
                          return { done: true, value: undefined }
                        }
                        return { done: true, value: undefined }
                      },
                    }
                  },
                }
              },
            }
            return q
          },
        }
      },
    }

    const session = createPgSession(fakeReserved as never, {
      readOnly: false,
      close: async () => {},
    })

    expect(await session.transaction?.()).toBe("idle")

    await session.execute("BEGIN").rowsAffected()
    expect(await session.transaction?.()).toBe("open")

    await expect(session.execute("SELECT 1 / 0").fetch(1)).rejects.toMatchObject({ kind: "other" })
    expect(await session.transaction?.()).toBe("failed")

    await session.execute("ROLLBACK").rowsAffected()
    expect(await session.transaction?.()).toBe("idle")

    // Server-cancelled statement inside an open transaction also reports failed from ReadyForQuery
    await session.execute("BEGIN").rowsAffected()
    expect(await session.transaction?.()).toBe("open")
    await expect(session.execute("SELECT pg_sleep(10)").fetch(1)).rejects.toMatchObject({
      kind: "cancelled",
    })
    expect(await session.transaction?.()).toBe("failed")
  })
})

describe("a server that refuses settings, as PgBouncer does", () => {
  const message = (type: string, body: Buffer) => {
    const length = Buffer.alloc(4)
    length.writeInt32BE(body.length + 4)
    return Buffer.concat([Buffer.from(type), length, body])
  }
  const refusal = (setting: string) =>
    message("E", Buffer.from(`SFATAL\0C08P01\0Munsupported startup parameter: ${setting}\0\0`))
  const ready = Buffer.concat([message("R", Buffer.alloc(4)), message("Z", Buffer.from("I"))])

  let server: ReturnType<typeof Bun.listen>
  beforeAll(() => {
    server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket, data) {
          const refused = ["default_transaction_read_only", "statement_timeout"].find((setting) =>
            data.includes(setting),
          )
          if (refused) socket.end(refusal(refused))
          else socket.write(ready)
        },
      },
    })
  })
  afterAll(() => server.stop(true))

  const connect = (readOnly: boolean, changes: Record<string, string> = {}) =>
    postgresDriver.connect(
      { host: "127.0.0.1", port: String(server.port), database: "d", user: "u", sslmode: "disable", ...changes },
      {},
      { readOnly },
    )

  test("a read-only session opens but runs no statements", async () => {
    const session = await connect(true)
    try {
      await expect((async () => session.execute("SELECT 1"))()).rejects.toMatchObject({
        kind: "other",
        message: expect.stringContaining("The server refused read-only mode"),
      })
      expect(Object.keys(session.extras!)).toEqual(["reservedKeywords"])
    } finally {
      await session.close()
    }
  })

  test("a statement timeout is refused with an explanation", async () => {
    for (const readOnly of [false, true]) {
      await expect(connect(readOnly, { statementTimeout: "200" })).rejects.toMatchObject({
        kind: "other",
        message: expect.stringContaining("The server refused the statement timeout"),
      })
    }
  })
})

const pgUrl = process.env.ROWHOUND_PG_URL
if (pgUrl) {
  const workerUrl = new URL("../src/worker.ts", import.meta.url).href
  const parsed = parsePostgresUrl(pgUrl)
  const pgFixture: ConformanceFixture = {
    async setup() {
      const schema = `rh_conf_${Math.random().toString(36).slice(2, 10)}`
      return {
        config: parsed.config,
        secrets: parsed.secrets,
        createWorker: () => new Worker(workerUrl),
        async cleanup() {
          const s = await postgresDriver.connect(parsed.config, parsed.secrets, { readOnly: false })
          try {
            await s.execute(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).rowsAffected()
          } finally {
            await s.close()
          }
        },
      }
    },
    sql: {
      typeCases: [
        { name: "null", sql: "SELECT NULL", expected: { kind: "null" } },
        { name: "integer", sql: "SELECT 42::int4", expected: { kind: "integer", value: 42 } },
        {
          name: "unsafe-int64",
          sql: "SELECT 9223372036854775807::int8",
          expected: { kind: "integer", value: "9223372036854775807" },
        },
        { name: "float", sql: "SELECT 3.25::float8", expected: { kind: "float", value: 3.25 } },
        { name: "text", sql: "SELECT 'rowhound'::text", expected: { kind: "text", value: "rowhound" } },
        { name: "boolean", sql: "SELECT true", expected: { kind: "boolean", value: true } },
        {
          name: "bytes",
          sql: "SELECT '\\x010203'::bytea",
          expected: { kind: "bytes", value: new Uint8Array([1, 2, 3]) },
        },
      ],
      stream100k: "SELECT generate_series(1, 100000) AS x",
      slowQuery: "SELECT pg_sleep(10)",
      setupIntrospection: [
        "DROP TABLE IF EXISTS rh_children CASCADE",
        "DROP TABLE IF EXISTS rh_parents CASCADE",
        "CREATE TABLE rh_parents (id SERIAL PRIMARY KEY, name TEXT NOT NULL)",
        "CREATE TABLE rh_children (id SERIAL PRIMARY KEY, parent_id INT NOT NULL REFERENCES rh_parents(id), title TEXT)",
        "CREATE INDEX idx_rh_children_title ON rh_children(title)",
        "CREATE OR REPLACE VIEW rh_child_titles AS SELECT id, title FROM rh_children",
      ],
      expectedSchema: "public",
      expectedObjects: [
        { name: "rh_parents", kind: "table" },
        { name: "rh_children", kind: "table" },
        { name: "rh_child_titles", kind: "view" },
      ],
      expectedTable: {
        name: "rh_children",
        columns: ["id", "parent_id", "title"],
        indexName: "idx_rh_children_title",
        foreignKeyColumn: "parent_id",
      },
      setupTransactionTable: [
        "DROP TABLE IF EXISTS rh_tx_test",
        "CREATE TABLE rh_tx_test (id INT PRIMARY KEY)",
      ],
      insertTxRow: (id) => `INSERT INTO rh_tx_test (id) VALUES (${id})`,
      selectTxCount: "SELECT COUNT(*)::int4 FROM rh_tx_test",
      beginTransaction: "BEGIN",
      commitTransaction: "COMMIT",
      rollbackTransaction: "ROLLBACK",
      failTransaction: "SELECT 1 / 0",
    },
  }

  /** Runs the conformance suite with other connection settings and returns the failed checks. */
  const conformanceFailures = async (
    config: Record<string, string>,
    secrets: Record<string, string>,
  ) => {
    const results = await runDriverConformance(postgresDriver, {
      ...pgFixture,
      setup: async () => ({ config, secrets, createWorker: () => new Worker(workerUrl) }),
    })
    return results.filter((result) => !result.passed)
  }

  describe("PostgreSQL live conformance (#13, #16)", () => {
    test(
      "passes conformance suite against PostgreSQL",
      async () => {
        const results = await runDriverConformance(postgresDriver, pgFixture)
        expect(results.every((r) => r.passed)).toBe(true)
      },
      30000,
    )
  })

  // A server whose certificate covers localhost and 127.0.0.1; see START_TLS_POSTGRES in workflow.py.
  const tlsUrl = process.env.ROWHOUND_PG_TLS_URL
  describe.skipIf(!tlsUrl)("PostgreSQL over TLS (#16)", () => {
    const tls = tlsUrl ? parsePostgresUrl(tlsUrl) : parsed
    const connect = (changes: Record<string, string>) =>
      postgresDriver.connect({ ...tls.config, ...changes }, tls.secrets, { readOnly: false })
    // An address of the same server that its certificate does not cover.
    const uncoveredHost = "127.0.0.2"

    test(
      "passes the conformance suite with verify-full and a client certificate",
      async () => {
        expect(tls.config.sslmode).toBe("verify-full")
        expect(await conformanceFailures(tls.config, tls.secrets)).toEqual([])
      },
      30000,
    )

    test("encrypts the connection and sends the client certificate", async () => {
      const session = await connect({})
      try {
        const rows = await session
          .execute("SELECT ssl, client_dn FROM pg_stat_ssl WHERE pid = pg_backend_pid()")
          .fetch(1)
        expect(rows).toEqual([
          [
            { kind: "boolean", value: true },
            { kind: "text", value: "/CN=rowhound" },
          ],
        ])
      } finally {
        await session.close()
      }
    })

    for (const sslmode of ["require", "verify-ca", "verify-full"]) {
      test(`${sslmode} refuses a server that the CA file did not sign`, async () => {
        // The client certificate did not sign the server's.
        await expect(connect({ sslmode, sslrootcert: tls.config.sslcert! })).rejects.toMatchObject({
          kind: "tls",
        })
      })
    }

    test("verify-full refuses a host that the certificate does not cover", async () => {
      await expect(connect({ host: uncoveredHost })).rejects.toMatchObject({ kind: "tls" })
    })

    test("verify-ca accepts a host that the certificate does not cover", async () => {
      const session = await connect({ host: uncoveredHost, sslmode: "verify-ca" })
      await session.close()
    })
  })

  // PgBouncer in transaction mode, in front of the PostgreSQL at ROWHOUND_PG_URL.
  const pgBouncerUrl = process.env.ROWHOUND_PGBOUNCER_URL
  describe.skipIf(!pgBouncerUrl)("PostgreSQL through PgBouncer (#16)", () => {
    const bouncer = pgBouncerUrl ? parsePostgresUrl(pgBouncerUrl) : parsed
    const config = { ...bouncer.config, noPreparedStatements: "true" }

    test(
      "passes the conformance suite with prepared statements disabled",
      async () => {
        expect(await conformanceFailures(config, bouncer.secrets)).toEqual([])
      },
      30000,
    )

    test("a read-only session lists the schema but runs no statements", async () => {
      const session = await postgresDriver.connect(config, bouncer.secrets, { readOnly: true })
      try {
        expect(await session.introspect.schemas()).toContain("public")
        await expect((async () => session.execute("SELECT 1"))()).rejects.toMatchObject({
        kind: "other",
        message: expect.stringContaining("The server refused read-only mode"),
      })
      } finally {
        await session.close()
      }
    })

    test("a statement timeout is refused with an explanation", async () => {
      await expect(
        postgresDriver.connect({ ...config, statementTimeout: "200" }, bouncer.secrets, {
          readOnly: false,
        }),
      ).rejects.toMatchObject({
        kind: "other",
        message: expect.stringContaining("The server refused the statement timeout"),
      })
    })
  })

  // An SSH server that reaches this PostgreSQL as "db.internal"; see START_BASTION in workflow.py.
  const sshUrl = process.env.ROWHOUND_SSH_URL ? new URL(process.env.ROWHOUND_SSH_URL) : null
  describe.skipIf(!sshUrl)("PostgreSQL through an SSH tunnel (#17)", () => {
    let dir: string
    let knownHostsFile: string
    let prompts: SshPrompt[]
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), "rowhound-known-hosts-"))
      knownHostsFile = join(dir, "known_hosts")
    })
    afterAll(() => rmSync(dir, { recursive: true, force: true }))
    beforeEach(() => {
      prompts = []
    })

    const openTunnel = (answer: string | null, password = sshUrl!.password) =>
      createSystemSshTunnel(
        {
          config: {
            host: sshUrl!.hostname,
            port: Number(sshUrl!.port),
            user: sshUrl!.username,
            knownHostsFile,
          },
          secrets: { password },
          remoteHost: "db.internal",
          remotePort: Number(parsed.config.port),
          onDrop: () => {},
        },
        {
          async onPrompt(prompt) {
            prompts.push(prompt)
            return answer
          },
        },
      )

    test("does not connect to an unknown server that the user rejects", async () => {
      await expect(openTunnel(null)).rejects.toMatchObject({ kind: "cancelled" })
      expect(prompts.map((prompt) => prompt.kind)).toEqual(["host-key"])
      expect(prompts[0]!.message).toContain("SHA256:")
      expect(existsSync(knownHostsFile)).toBe(false)
    })

    test(
      "passes the conformance suite after the user accepts the server",
      async () => {
        const tunnel = await openTunnel("yes")
        expect(prompts.map((prompt) => prompt.kind)).toEqual(["host-key"])
        const config = {
          ...parsed.config,
          host: tunnel.localHost,
          port: String(tunnel.localPort),
        }
        try {
          expect(await conformanceFailures(config, parsed.secrets)).toEqual([])
        } finally {
          await tunnel.close()
        }
      },
      30000,
    )

    test("asks for the password when the server refuses the saved one", async () => {
      const tunnel = await openTunnel(sshUrl!.password, "wrong")
      await tunnel.close()
      expect(prompts.map((prompt) => prompt.kind)).toEqual(["secret"])
    })

    test("refuses a server whose key has changed, without asking", async () => {
      const saved = readFileSync(knownHostsFile, "utf8")
      const other = join(dir, "other")
      Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", other])
      const key = readFileSync(`${other}.pub`, "utf8").split(" ").slice(0, 2).join(" ")
      writeFileSync(knownHostsFile, `[${sshUrl!.hostname}]:${sshUrl!.port} ${key}\n`)
      try {
        await expect(openTunnel("yes")).rejects.toMatchObject({ kind: "tls" })
        expect(prompts).toEqual([])
      } finally {
        writeFileSync(knownHostsFile, saved)
      }
    })
  })

  describe("PostgreSQL session with an unfinished result", () => {
    test(
      "closes the unfinished cursor when the next query starts",
      async () => {
        const session = await postgresDriver.connect(parsed.config, parsed.secrets, {
          readOnly: false,
        })
        try {
          const first = session.execute("SELECT generate_series(1, 10) AS x")
          expect(await first.fetch(1)).toEqual([[{ kind: "integer", value: 1 }]])

          const second = session.execute("SELECT 42::int4")
          expect(await second.fetch(1)).toEqual([[{ kind: "integer", value: 42 }]])

          await expect(first.fetch(10)).rejects.toMatchObject({ kind: "cancelled" })
        } finally {
          await session.close()
        }
      },
      5000,
    )

    test(
      "closes the unfinished cursor before EXPLAIN runs",
      async () => {
        const session = await postgresDriver.connect(parsed.config, parsed.secrets, {
          readOnly: false,
        })
        try {
          const first = session.execute("SELECT generate_series(1, 10) AS x")
          expect(await first.fetch(1)).toEqual([[{ kind: "integer", value: 1 }]])

          const plan = await session.extras!.explain!.run("SELECT 1")
          expect(Array.isArray(plan)).toBe(true)

          await expect(first.fetch(10)).rejects.toMatchObject({ kind: "cancelled" })
        } finally {
          await session.close()
        }
      },
      5000,
    )

    const sessionCalls: Array<[string, (s: Session) => Promise<unknown>]> = [
      ["introspect.schemas", (s) => s.introspect.schemas()],
      ["introspect.objects", (s) => s.introspect.objects("pg_catalog")],
      ["introspect.describe", (s) => s.introspect.describe("pg_catalog", "pg_class")],
      ["reservedKeywords", (s) => s.extras!.reservedKeywords!.run()],
    ]
    for (const [name, call] of sessionCalls) {
      test(
        `closes the unfinished cursor before ${name} runs`,
        async () => {
          const session = await postgresDriver.connect(parsed.config, parsed.secrets, {
            readOnly: false,
          })
          try {
            const first = session.execute("SELECT generate_series(1, 10) AS x")
            expect(await first.fetch(1)).toEqual([[{ kind: "integer", value: 1 }]])

            await call(session)

            await expect(first.fetch(10)).rejects.toMatchObject({ kind: "cancelled" })
          } finally {
            await session.close()
          }
        },
        5000,
      )
    }
  })
}
