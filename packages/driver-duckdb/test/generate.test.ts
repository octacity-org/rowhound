import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { generateData } from "@rowhound/driver-api"
import { duckdbDriver } from "../src/index.ts"

test("generates data for DuckDB's types", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rowhound-generate-duckdb-"))
  const path = join(dir, "a.duckdb")
  await duckdbDriver.createDatabase!(path)
  const session = await duckdbDriver.connect({ path }, {}, { readOnly: false })
  const rows = async (sql: string) =>
    ((await session.execute(sql).fetch(1000)) ?? []).map((row) => row.map((cell) => (cell as { value?: unknown }).value))
  try {
    for (const sql of [
      "CREATE SEQUENCE ids; CREATE TYPE mood AS ENUM ('ok', 'it''s bad')",
      `CREATE TABLE people (id INTEGER PRIMARY KEY DEFAULT nextval('ids'), name VARCHAR NOT NULL, mood mood NOT NULL,
        twice INTEGER GENERATED ALWAYS AS (id * 2) VIRTUAL, price DECIMAL(5,1) NOT NULL CHECK (price >= 2 AND price < 9),
        key UUID UNIQUE, list INTEGER[] NOT NULL, added TIMESTAMPTZ NOT NULL, born DATE NOT NULL, t TIME NOT NULL,
        span INTERVAL NOT NULL, data BLOB NOT NULL, ok BOOLEAN NOT NULL, big HUGEINT NOT NULL, s STRUCT(a INTEGER))`,
      "CREATE TABLE pets (id BIGINT PRIMARY KEY, owner INTEGER NOT NULL REFERENCES people (id), kind VARCHAR CHECK (kind IN ('cat', 'dog')))",
    ]) await session.execute(sql).rowsAffected()
    const result = await generateData(
      session,
      duckdbDriver.dialect,
      { schema: "main", tables: [{ name: "pets", rows: 800 }, { name: "people", rows: 600 }] },
      { onProgress() {}, signal: new AbortController().signal },
    )
    expect(result).toEqual({ tables: [{ name: "people", rows: 600 }, { name: "pets", rows: 800 }], warnings: [] })
    expect(await rows("SELECT DISTINCT mood::VARCHAR FROM people ORDER BY 1")).toEqual([["it's bad"], ["ok"]])
    expect(await rows("SELECT count(*), count(DISTINCT id), min(price) >= 2, max(price) < 9 FROM people")).toEqual([[600, 600, true, true]])
    expect(await rows("SELECT DISTINCT kind FROM pets WHERE kind IS NOT NULL ORDER BY 1")).toEqual([["cat"], ["dog"]])
  } finally {
    await session.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
