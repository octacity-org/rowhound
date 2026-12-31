import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { DriverConnection, type GenerateProgress, type Session, type WorkerLike } from "@rowhound/driver-api"
import { parsePostgresUrl, postgresDriver } from "../src/index.ts"

const pgUrl = process.env.ROWHOUND_PG_URL
describe.skipIf(!pgUrl)("PostgreSQL data generation", () => {
  const { config, secrets } = pgUrl ? parsePostgresUrl(pgUrl) : { config: {}, secrets: {} }
  const schema = `rh_generate_${Math.random().toString(36).slice(2, 10)}`
  let session: Session
  let connection: DriverConnection
  const rows = async (sql: string) =>
    ((await session.execute(sql).fetch(1000)) ?? []).map((row) => row.map((cell) => (cell as { value?: unknown }).value))
  const generate = (tables: Record<string, number>, control = {}) =>
    connection.generate({ schema, tables: Object.entries(tables).map(([name, count]) => ({ name, rows: count })) }, control)

  beforeAll(async () => {
    session = await postgresDriver.connect(config, secrets, { readOnly: false })
    connection = new DriverConnection({
      createWorker: () => new Worker(new URL("../src/worker.ts", import.meta.url).href) as unknown as WorkerLike,
      config,
      secrets,
    })
    for (const sql of [
      `CREATE SCHEMA ${schema}`,
      `CREATE SCHEMA ${schema}_b`,
      `SET search_path = ${schema}`,
      "CREATE TYPE mood AS ENUM ('ok', 'it''s bad')",
      `CREATE TABLE ${schema}_b.places (code char(2) PRIMARY KEY, city text NOT NULL)`,
      `INSERT INTO ${schema}_b.places VALUES ('DE', 'Berlin'), ('TR', 'Izmir')`,
      `CREATE TABLE people (
        id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, key uuid NOT NULL UNIQUE, email varchar(60) NOT NULL UNIQUE,
        place char(2) NOT NULL REFERENCES ${schema}_b.places, mood mood NOT NULL,
        status text NOT NULL CHECK (status IN ('a', 'b')), price numeric(6,2) NOT NULL CHECK (price > 0),
        age smallint NOT NULL CHECK (age >= 18 AND age <= 20), twice int GENERATED ALWAYS AS (age * 2) STORED,
        tags text[] NOT NULL, extra jsonb NOT NULL, born date NOT NULL, at timestamptz NOT NULL DEFAULT now(),
        t time NOT NULL, span interval NOT NULL, data bytea NOT NULL, ok boolean NOT NULL, ip inet NOT NULL,
        ratio double precision NOT NULL, big bigint NOT NULL, spot point)`,
      "CREATE TABLE friends (a int REFERENCES people, b int REFERENCES people, note varchar(5), PRIMARY KEY (a, b))",
      "CREATE TABLE odd (spot point NOT NULL)",
      "CREATE TABLE slow (title text)",
    ]) await session.execute(sql).fetch(1)
  })

  afterAll(async () => {
    await connection?.close()
    await session?.execute(`DROP SCHEMA ${schema}, ${schema}_b CASCADE`).fetch(1)
    await session?.close()
  })

  test("fills PostgreSQL's types and links to another schema", async () => {
    for (const _ of [1, 2]) {
      expect(await generate({ friends: 500, people: 700 })).toEqual({
        tables: [{ name: "people", rows: 700 }, { name: "friends", rows: 500 }],
        warnings: [],
      })
    }
    expect(await rows("SELECT count(*)::int, count(DISTINCT email)::int, min(age)::int, max(age)::int FROM people")).toEqual([[1400, 1400, 18, 20]])
    expect(await rows("SELECT DISTINCT mood::text FROM people ORDER BY 1")).toEqual([["it's bad"], ["ok"]])
  })

  test("adds nothing when it stops or cannot make a value", async () => {
    await expect(generate({ slow: 10, odd: 5 })).rejects.toMatchObject({
      message: "Rowhound cannot make values for odd.spot, which has the type point. No rows were added.",
    })
    const stop = new AbortController()
    await expect(
      generate({ slow: 1_000_000 }, { signal: stop.signal, onProgress: ({ rows: count }: GenerateProgress) => count > 0 && stop.abort() }),
    ).rejects.toEqual({ kind: "cancelled", message: "Stopped. No rows were added." })
    expect(await rows("SELECT count(*)::int FROM slow")).toEqual([[0]])
  })
})
