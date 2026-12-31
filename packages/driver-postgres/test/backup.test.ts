import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DriverConnection, type BackupOptions, type BackupProgress, type WorkerLike } from "@rowhound/driver-api"
import { choosePgDump, pgDumpArguments, pgDumpEnvironment, readPgDumpMessages } from "../src/backup.ts"
import { parsePostgresUrl, postgresDriver } from "../src/index.ts"

describe("pg_dump", () => {
  test("uses the oldest program that is new enough for the server", () => {
    const found = [
      { path: "/16", major: 16 },
      { path: "/18", major: 18 },
      { path: "/17", major: 17 },
      { path: "/17-again", major: 17 },
    ]
    expect(choosePgDump(found, 17)).toBe("/17")
    expect(choosePgDump(found, 9)).toBe("/16")
    expect(() => choosePgDump(found, 19)).toThrow(
      expect.objectContaining({
        kind: "other",
        message:
          "The server runs PostgreSQL 19, and the newest pg_dump on this computer is version 18. Install the PostgreSQL 19 client tools or newer, then try again.",
      }),
    )
    expect(() => choosePgDump([], 17)).toThrow(
      expect.objectContaining({
        message:
          "Rowhound needs PostgreSQL's pg_dump program for a backup, and did not find it on this computer. Install the PostgreSQL 17 client tools or newer, then try again.",
      }),
    )
  })

  test("gets the connection through its environment, and nothing from the user's own settings", () => {
    const inherited = { PATH: "/bin", PGHOST: "elsewhere", PGOPTIONS: "-c x=y", PGSERVICE: "prod" }
    expect(
      pgDumpEnvironment(
        {
          host: "db.example",
          port: "6000",
          database: "shop",
          user: "ann",
          sslmode: "verify-ca",
          sslrootcert: "/ca",
          sslcert: "/cert",
          sslkey: "/key",
          connectTimeout: "12.5",
        },
        { password: "secret" },
        inherited,
      ),
    ).toEqual({
      PATH: "/bin",
      LC_ALL: "C",
      LC_MESSAGES: "C",
      PGAPPNAME: "Rowhound",
      PGCONNECT_TIMEOUT: "12",
      PGDATABASE: "shop",
      PGHOST: "db.example",
      PGPASSWORD: "secret",
      PGPORT: "6000",
      PGSSLCERT: "/cert",
      PGSSLKEY: "/key",
      PGSSLMODE: "verify-ca",
      PGSSLROOTCERT: "/ca",
      PGUSER: "ann",
    })
    expect(
      pgDumpEnvironment({ database: "d", user: "u", socketDir: "/run/pg/", host: "ignored" }, {}, {}),
    ).toMatchObject({ PGHOST: "/run/pg", PGPORT: "5432", PGSSLMODE: "prefer" })
    // Like the driver, which checks against the system's certificates without a CA file.
    expect(
      pgDumpEnvironment({ database: "d", user: "u", sslmode: "verify-full" }, {}, {}).PGSSLROOTCERT,
    ).toBe("system")
    expect(() =>
      pgDumpEnvironment({ database: "d", user: "u", sslkey: "/key" }, { sslkeypassphrase: "p" }, {}),
    ).toThrow(expect.objectContaining({ message: expect.stringContaining("client key that has a passphrase") }))
  })

  test("names a schema or a table exactly, not as a pattern", () => {
    const file = ["--file=/tmp/x", "--no-password", "--verbose"]
    expect(pgDumpArguments({ destinationPath: "/x", contents: "all" }, "/tmp/x")).toEqual(file)
    expect(
      pgDumpArguments({ destinationPath: "/x", contents: "structure", scope: { schema: "My*" } }, "/tmp/x"),
    ).toEqual([...file, "--schema-only", "--strict-names", '--schema="My*"'])
    expect(
      pgDumpArguments(
        { destinationPath: "/x", contents: "data", scope: { schema: "s", table: 'a"b.c' } },
        "/tmp/x",
      ),
    ).toEqual([...file, "--data-only", "--strict-names", '--table="s"."a""b.c"'])
  })

  test("tells warnings and errors from its progress messages", () => {
    const messages = `pg_dump: reading schemas
pg_dump: warning: there are circular foreign-key constraints on this table:
pg_dump: detail: node
pg_dump: hint: You might not be able to restore the dump.
pg_dump: dumping contents of table "public.t"
pg_dump: error: query failed: ERROR:  permission denied for table t
pg_dump: detail: Query was: LOCK TABLE`
    expect(readPgDumpMessages(messages)).toEqual({
      warnings: [
        "there are circular foreign-key constraints on this table: node You might not be able to restore the dump.",
      ],
      error: "query failed: ERROR:  permission denied for table t\nQuery was: LOCK TABLE",
    })
  })
})

const pgUrl = process.env.ROWHOUND_PG_URL
describe.skipIf(!pgUrl)("PostgreSQL backup", () => {
  const parsed = pgUrl ? parsePostgresUrl(pgUrl) : { config: {}, secrets: {} }
  const schema = `rh backup "${Math.random().toString(36).slice(2, 10)}"`
  const quoted = postgresDriver.dialect.quoteIdentifier(schema)
  const dir = join(tmpdir(), `rowhound-backup-postgres-${crypto.randomUUID()}`)
  const destination = join(dir, "backup.sql")

  async function run(...statements: string[]) {
    const session = await postgresDriver.connect(parsed.config, parsed.secrets, { readOnly: false })
    try {
      let rows: unknown[] | null = null
      for (const sql of statements) rows = await session.execute(sql).fetch(100)
      return rows
    } finally {
      await session.close()
    }
  }

  async function backup(
    options: Partial<BackupOptions> = {},
    control: { signal?: AbortSignal; onProgress?: (progress: BackupProgress) => void } = {},
    config = parsed.config,
  ) {
    const connection = new DriverConnection({
      createWorker: () => new Worker(new URL("../src/worker.ts", import.meta.url).href) as unknown as WorkerLike,
      config,
      secrets: parsed.secrets,
    })
    try {
      return await connection.backup({ destinationPath: destination, contents: "all", scope: { schema }, ...options }, control)
    } finally {
      await connection.close()
    }
  }

  // Not in the body above, which also runs when these tests are skipped.
  beforeAll(async () => {
    mkdirSync(dir)
    await run(
      `CREATE SCHEMA ${quoted}`,
      `CREATE TABLE ${quoted}.parent (id serial PRIMARY KEY, name text)`,
      `CREATE TABLE ${quoted}.child (parent int REFERENCES ${quoted}.parent (id))`,
      `INSERT INTO ${quoted}.parent (name) VALUES ('it''s one'), (NULL)`,
      `INSERT INTO ${quoted}.child VALUES (1)`,
      `CREATE VIEW ${quoted}.names AS SELECT name FROM ${quoted}.parent`,
    )
  })

  afterAll(async () => {
    await run(`DROP SCHEMA IF EXISTS ${quoted} CASCADE`)
    rmSync(dir, { recursive: true, force: true })
  })

  test("writes one schema with its rows, and reports the tables", async () => {
    const seen: BackupProgress[] = []
    expect(await backup({}, { onProgress: (progress) => seen.push(progress) })).toEqual({ warnings: [] })
    const sql = readFileSync(destination, "utf8")
    expect(sql).toContain(`CREATE SCHEMA ${quoted}`)
    expect(sql).toContain(`CREATE VIEW ${quoted}.names`)
    expect(sql).toContain("it's one")
    expect(seen.map(({ object }) => object)).toContain(`${schema}.parent`)
    expect(readdirSync(dir)).toEqual(["backup.sql"])
  })

  test("writes the whole database, one table, only the structure or only the rows", async () => {
    await backup({ scope: undefined })
    expect(readFileSync(destination, "utf8")).toContain(`CREATE TABLE ${quoted}.parent`)
    await backup({ scope: { schema, table: "parent" }, contents: "structure" })
    let sql = readFileSync(destination, "utf8")
    expect(sql).toContain(`CREATE TABLE ${quoted}.parent`)
    expect(sql).not.toContain(".child")
    expect(sql).not.toContain("it's one")
    await backup({ scope: { schema, table: "parent" }, contents: "data" })
    sql = readFileSync(destination, "utf8")
    expect(sql).toContain("it's one")
    expect(sql).not.toContain("CREATE TABLE")
  })

  test("reports what pg_dump says when it fails, and leaves no file", async () => {
    rmSync(destination, { force: true })
    const result = await backup({ scope: { schema, table: "missing" } }).catch((error) => error)
    expect(result.kind).toBe("other")
    expect(result.message).toContain("no matching tables were found")
    expect(readdirSync(dir)).toEqual([])
  })

  test("cancelling stops pg_dump and leaves no file", async () => {
    rmSync(destination, { force: true })
    // Holds a lock that pg_dump waits for.
    const blocker = await postgresDriver.connect(parsed.config, parsed.secrets, { readOnly: false })
    try {
      await blocker.execute("BEGIN").rowsAffected()
      await blocker.execute(`LOCK TABLE ${quoted}.parent IN ACCESS EXCLUSIVE MODE`).rowsAffected()
      const controller = new AbortController()
      const running = backup({}, { signal: controller.signal }).catch((error) => error)
      while (
        !(await run(
          "SELECT 1 FROM pg_stat_activity WHERE application_name = 'Rowhound' AND wait_event_type = 'Lock' AND query LIKE 'LOCK TABLE%'",
        ))?.length
      ) {
        await Bun.sleep(50)
      }
      controller.abort()
      expect(await running).toEqual({ kind: "cancelled", message: "Backup cancelled" })
      expect(readdirSync(dir)).toEqual([])
    } finally {
      await blocker.close()
    }
  }, 20000)

  const tlsUrl = process.env.ROWHOUND_PG_TLS_URL
  test.skipIf(!tlsUrl)("backs up over TLS with a client certificate", async () => {
    await backup({ scope: undefined }, {}, parsePostgresUrl(tlsUrl!).config)
    expect(readFileSync(destination, "utf8")).toContain("PostgreSQL database dump complete")
  })

  const pgBouncerUrl = process.env.ROWHOUND_PGBOUNCER_URL
  test.skipIf(!pgBouncerUrl)("refuses to run through PgBouncer", async () => {
    const config = { ...parsePostgresUrl(pgBouncerUrl!).config, noPreparedStatements: "true" }
    expect(await backup({}, {}, config).catch((error) => error)).toMatchObject({
      kind: "other",
      message: expect.stringContaining("Connect directly to PostgreSQL"),
    })
  })
})
