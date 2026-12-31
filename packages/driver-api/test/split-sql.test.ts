import { describe, expect, test } from "bun:test"
import type { Dialect } from "../src/index.ts"
import { splitSql, type ScriptPart } from "../src/split-sql.ts"

const quoteIdentifier = (name: string) => `"${name}"`
const sqlite: Dialect = { base: "sqlite", identifierQuotes: '`"[', quoteIdentifier }
const postgres: Dialect = { base: "postgres", dollarQuotedStrings: true, quoteIdentifier }
const duckdb: Dialect = { base: "standard", dollarQuotedStrings: true, quoteIdentifier }

type Read = { line: number; text: string; data?: string } | { line: number; command: string }

async function read(script: string, dialect: Dialect, chunkSize: number): Promise<Read[]> {
  async function* chunks() {
    for (let at = 0; at < script.length; at += chunkSize) yield script.slice(at, at + chunkSize)
  }
  const parts: Read[] = []
  for await (const part of splitSql(chunks(), dialect) as AsyncIterable<ScriptPart>) {
    if (part.kind === "command") parts.push({ line: part.line, command: part.text })
    else if (part.kind === "statement") parts.push({ line: part.line, text: part.text })
    else {
      let data = ""
      for await (const chunk of part.data) data += chunk
      parts.push({ line: part.line, text: part.text, data })
    }
  }
  return parts
}

/** Reads the script in one piece and in many, which must not differ. */
async function split(script: string, dialect: Dialect) {
  const whole = await read(script, dialect, script.length)
  for (const size of [1, 2, 3, 7]) expect(await read(script, dialect, size)).toEqual(whole)
  return whole
}

const texts = async (script: string, dialect: Dialect) =>
  (await split(script, dialect)).map((part) => ("text" in part ? part.text : part.command))

describe("splitSql", () => {
  test("gives each statement with the line it starts on", async () => {
    expect(await split("-- a; b\nSELECT 1;\n\n;; /* ; */ SELECT\n 2 ;SELECT 3", sqlite)).toEqual([
      { line: 2, text: "SELECT 1" },
      { line: 4, text: "SELECT\n 2" },
      { line: 5, text: "SELECT 3" },
    ])
    expect(await split("-- nothing\n", sqlite)).toEqual([])
  })

  test("leaves semicolons in strings, names and comments alone", async () => {
    const one = `SELECT 'a;''b;', "c;""d;" -- it's; \n , 1`
    for (const dialect of [sqlite, postgres, duckdb]) expect(await texts(`${one};SELECT 2`, dialect)).toEqual([one, "SELECT 2"])
    expect(await texts("SELECT `a;`, [b;'] ; SELECT 2", sqlite)).toEqual(["SELECT `a;`, [b;']", "SELECT 2"])
    // A backslash is an ordinary character, except in PostgreSQL's E'' strings.
    expect(await texts("SELECT 'a\\'; SELECT 2", postgres)).toEqual(["SELECT 'a\\'", "SELECT 2"])
    expect(await texts("SELECT E'a\\';''\\\\'; SELECT 2", postgres)).toEqual(["SELECT E'a\\';''\\\\'", "SELECT 2"])
    expect(await texts("SET standard_conforming_strings = off; SELECT 'a\\';'; SELECT 2", postgres)).toEqual([
      "SET standard_conforming_strings = off",
      "SELECT 'a\\';'",
      "SELECT 2",
    ])
  })

  test("knows dollar quotes and nested comments", async () => {
    const body = "SELECT $$a;$$, $x$b;$$;$x$, a$b$c /* /* ; */ ; */"
    for (const dialect of [postgres, duckdb]) expect(await texts(`${body}; SELECT $1`, dialect)).toEqual([body, "SELECT $1"])
    expect(await texts("SELECT 1 /* /* ; */; SELECT 2", sqlite)).toEqual(["SELECT 1 /* /* ; */", "SELECT 2"])
  })

  test("keeps the body of a trigger, routine or rule together", async () => {
    const trigger =
      "CREATE TEMP TRIGGER t AFTER INSERT ON a BEGIN SELECT CASE WHEN 1 THEN 2 END; UPDATE a SET b = 1; -- done;\n END"
    expect(await texts(`${trigger};SELECT 2;`, sqlite)).toEqual([trigger, "SELECT 2"])
    const routine =
      "CREATE OR REPLACE FUNCTION f() RETURNS int BEGIN ATOMIC SELECT CASE WHEN true THEN 1 END; SELECT 2; END"
    const rule = "CREATE RULE r AS ON INSERT TO a DO (SELECT 1; SELECT 2)"
    expect(await texts(`${routine};${rule};BEGIN;SELECT 2;`, postgres)).toEqual([routine, rule, "BEGIN", "SELECT 2"])
  })

  test("reads the rows of COPY and psql's commands", async () => {
    const script = "\\restrict abc\nCOPY t (a) FROM stdin;\n1\n;'\\\\.\n\\.\n\nCOPY t FROM STDIN WITH (FORMAT csv);\r\n\\.\r\nSELECT 1;\n\\connect x\n"
    expect(await split(script, postgres)).toEqual([
      { line: 1, command: "\\restrict abc" },
      { line: 2, text: "COPY t (a) FROM stdin", data: "1\n;'\\\\.\n" },
      { line: 7, text: "COPY t FROM STDIN WITH (FORMAT csv)", data: "" },
      { line: 9, text: "SELECT 1" },
      { line: 10, command: "\\connect x" },
    ])
    expect(read("COPY t FROM stdin;\n1\n2", postgres, 5)).rejects.toMatchObject({
      message: "The file ends in the middle of the rows for COPY.",
    })
  })

  test("reads a very long statement in reasonable time", async () => {
    const text = `INSERT INTO t VALUES ${"(1, 'some text', NULL),".repeat(400_000)}(1, '', NULL)`
    const started = performance.now()
    expect(await read(`${text};`, sqlite, 1 << 20)).toEqual([{ line: 1, text }])
    expect(performance.now() - started).toBeLessThan(5000)
  })
})
