import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DriverConnection, type ImportOptions, type ImportProgress, type WorkerLike } from "@rowhound/driver-api"
import { parsePostgresUrl, postgresDriver } from "../src/index.ts"

const pgUrl = process.env.ROWHOUND_PG_URL
describe.skipIf(!pgUrl)("PostgreSQL import", () => {
  const parsed = pgUrl ? parsePostgresUrl(pgUrl) : { config: {}, secrets: {} }
  const schema = `rh_import_${Math.random().toString(36).slice(2, 10)}`
  const dir = join(tmpdir(), `rowhound-import-postgres-${crypto.randomUUID()}`)
  const sourcePath = join(dir, "script.sql")

  async function run(...statements: string[]) {
    const session = await postgresDriver.connect(parsed.config, parsed.secrets, { readOnly: false })
    try {
      let rows: unknown[] | null = null
      for (const sql of statements) rows = await session.execute(sql).fetch(100)
      return rows as { value: unknown }[][] | null
    } finally {
      await session.close()
    }
  }

  const values = async (sql: string) => ((await run(sql)) ?? []).map((row) => row.map(({ value }) => value))

  async function use<T>(work: (connection: DriverConnection) => Promise<T>, config = parsed.config) {
    const connection = new DriverConnection({
      createWorker: () => new Worker(new URL("../src/worker.ts", import.meta.url).href) as unknown as WorkerLike,
      config,
      secrets: parsed.secrets,
    })
    try {
      return await work(connection)
    } finally {
      await connection.close()
    }
  }

  function runImport(
    script: string,
    options: Partial<ImportOptions> = {},
    control: { signal?: AbortSignal; onProgress?: (progress: ImportProgress) => void } = {},
    config = parsed.config,
  ) {
    writeFileSync(sourcePath, script)
    return use((connection) => connection.import({ sourcePath, onError: "undo", ...options }, control), config)
  }

  beforeAll(() => mkdirSync(dir))
  beforeEach(async () => void (await run(`DROP SCHEMA IF EXISTS ${schema} CASCADE`, `CREATE SCHEMA ${schema}`)))
  afterAll(async () => {
    await run(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    rmSync(dir, { recursive: true, force: true })
  })

  test("restores a file from pg_dump", async () => {
    await run(
      `CREATE TABLE ${schema}.parent (id serial PRIMARY KEY, name text)`,
      `CREATE TABLE ${schema}.child (parent int REFERENCES ${schema}.parent (id))`,
      `CREATE TABLE ${schema}.empty (x int)`,
      `CREATE FUNCTION ${schema}.f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END`,
      `CREATE FUNCTION ${schema}.g() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN 3; END; $$`,
      `INSERT INTO ${schema}.parent (name) VALUES (E'it''s; \\\\. é\\n\\\\.\\n'), (NULL)`,
      `INSERT INTO ${schema}.parent (name) SELECT repeat('x', 100) FROM generate_series(1, 30000)`,
      `INSERT INTO ${schema}.child VALUES (1)`,
    )
    const checksum = `SELECT count(*), md5(string_agg(p::text, ',' ORDER BY id)) FROM ${schema}.parent p`
    const before = await values(checksum)
    await use((connection) => connection.backup({ destinationPath: sourcePath, contents: "all", scope: { schema } }))
    const script = readFileSync(sourcePath, "utf8")
    expect(script).toContain("FROM stdin;")

    await expect(runImport(script)).rejects.toMatchObject({
      message: expect.stringMatching(/^Line \d+: schema ".*" already exists\. Nothing was imported\.$/),
    })
    await run(`DROP SCHEMA ${schema} CASCADE`)
    expect((await runImport(script)).warnings).toEqual([])
    expect(await values(checksum)).toEqual(before)
    expect(await values(`SELECT ${schema}.f(), ${schema}.g(), nextval('${schema}.parent_id_seq')`)).toEqual([[2, 3, 30003]])
    expect(await values(`SELECT parent FROM ${schema}.child`)).toEqual([[1]])
  }, 30000)

  test("says which line is wrong, also within a statement and in COPY's rows", async () => {
    await expect(runImport(`CREATE TABLE ${schema}.a (x int);\nSELECT 'é\n'\n FRO 1;`)).rejects.toMatchObject({
      message: expect.stringMatching(/^Line 4: syntax error .* Nothing was imported\.$/),
    })
    await expect(
      runImport(`CREATE TABLE ${schema}.a (x int);\nCOPY ${schema}.a FROM stdin;\n1\nb\n\\.\n`),
    ).rejects.toMatchObject({
      message:
        'Line 2: invalid input syntax for type integer: "b" (COPY a, line 2, column x: "b"). Nothing was imported.',
    })
    await expect(runImport(`CREATE TABLE ${schema}.a (x int);\nCOPY ${schema}.a FROM stdin;\n1\n`)).rejects.toMatchObject({
      message: "Line 2: The file ends in the middle of the rows for COPY. Nothing was imported.",
    })
    expect(await values(`SELECT 1 FROM pg_tables WHERE schemaname = '${schema}'`)).toEqual([])
  })

  test("keeps earlier statements when asked to, and refuses what only psql can do", async () => {
    await expect(
      runImport(
        `CREATE TABLE ${schema}.a (x int);\nCOPY ${schema}.a FROM stdin;\n1\n\\.\nCREATE INDEX CONCURRENTLY i ON ${schema}.a (x);\n\\connect other\n`,
        { onError: "keep" },
      ),
    ).rejects.toMatchObject({
      message:
        "Line 6: \\connect is a command for PostgreSQL's psql program, which Rowhound cannot run. The 3 statements before it were kept.",
    })
    expect(await values(`SELECT x FROM ${schema}.a`)).toEqual([[1]])
    await expect(runImport("SET client_encoding = 'LATIN1';")).rejects.toMatchObject({
      message: expect.stringContaining("The file uses the encoding LATIN1"),
    })
  })

  test("cancelling stops a running statement and running COPY", async () => {
    for (const script of [
      `CREATE TABLE ${schema}.a (x int);SELECT pg_sleep(60);`,
      `CREATE TABLE ${schema}.a (x text);COPY ${schema}.a FROM stdin;\n${`${"y".repeat(99)}\n`.repeat(600_000)}\\.\n`,
    ]) {
      const controller = new AbortController()
      const started = performance.now()
      const running = runImport(script, {}, { signal: controller.signal, onProgress: () => {
        setTimeout(() => controller.abort(), 50)
      } })
      await expect(running).rejects.toEqual({ kind: "cancelled", message: "Import stopped. Nothing was imported." })
      expect(performance.now() - started).toBeLessThan(10_000)
      expect(await values(`SELECT 1 FROM pg_tables WHERE schemaname = '${schema}'`)).toEqual([])
    }
  }, 30000)

  const pgBouncerUrl = process.env.ROWHOUND_PGBOUNCER_URL
  test.skipIf(!pgBouncerUrl)("refuses to run through PgBouncer", async () => {
    const config = { ...parsePostgresUrl(pgBouncerUrl!).config, noPreparedStatements: "true" }
    await expect(runImport("SELECT 1", {}, {}, config)).rejects.toMatchObject({
      message: expect.stringContaining("Connect directly to PostgreSQL"),
    })
  })
})
