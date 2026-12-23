import { describe, expect, it } from "vitest"
import { createSqlDocument, type SqlDialect } from "../src/index.ts"

const pgDialect: SqlDialect = {
  base: "postgres",
  reservedKeywords: ["select", "from", "where", "table", "insert", "update", "delete"],
  dollarQuotedStrings: true,
  quoteIdentifier: (name) => `"${name.replaceAll('"', '""')}"`,
}

const sqliteDialect: SqlDialect = {
  base: "sqlite",
  identifierQuotes: '`"[',
  quoteIdentifier: (name) => `"${name.replaceAll('"', '""')}"`,
}

const standardDialect: SqlDialect = {
  base: "standard",
  quoteIdentifier: (name) => `"${name.replaceAll('"', '""')}"`,
}

describe("sql-syntax token spans", () => {
  it("highlights PostgreSQL keywords, strings, numbers, comments, and dollar-quoted strings", () => {
    const sql = "-- note\nSELECT id, 'hi', 42, $$hello; world$$ FROM users"
    const doc = createSqlDocument(pgDialect, sql)
    const tokens = doc.tokens()

    const byText = (fragment: string) => {
      const idx = sql.indexOf(fragment)
      return tokens.find((t) => t.from === idx && t.to === idx + fragment.length)
    }

    expect(byText("-- note")?.kind).toBe("comment")
    expect(byText("SELECT")?.kind).toBe("keyword")
    expect(byText("'hi'")?.kind).toBe("string")
    expect(byText("42")?.kind).toBe("number")
    expect(byText("$$hello; world$$")?.kind).toBe("string")
    expect(byText("FROM")?.kind).toBe("keyword")
  })

  it("treats [my col] as one quoted identifier in SQLite", () => {
    const sql = "SELECT [my col], `other col`, \"third col\" FROM [my table]"
    const doc = createSqlDocument(sqliteDialect, sql)
    const tokens = doc.tokens()

    const bracketCol = sql.indexOf("[my col]")
    const match = tokens.find(
      (t) => t.from === bracketCol && t.to === bracketCol + "[my col]".length,
    )
    expect(match).toBeDefined()
    expect(match?.kind).toBe("quoted-identifier")
  })

  it("paints non-reserved keywords as identifiers when they match known schema names", () => {
    const sql = "SELECT data, action FROM events"
    const doc = createSqlDocument(pgDialect, sql)

    const selectIdx = sql.indexOf("SELECT")
    const dataIdx = sql.indexOf("data")
    const actionIdx = sql.indexOf("action")

    // Without knownIdentifiers, PostgreSQL paints `data` and `action` as keywords
    const plainTokens = doc.tokens()
    expect(plainTokens.find((t) => t.from === dataIdx)?.kind).toBe("keyword")
    expect(plainTokens.find((t) => t.from === actionIdx)?.kind).toBe("keyword")

    // With knownIdentifiers, non-reserved keywords matching schema names paint as identifiers,
    // while reserved keywords (SELECT) remain keywords.
    const known = new Set(["data", "select"])
    const tokens = doc.tokens({ knownIdentifiers: known })

    expect(tokens.find((t) => t.from === selectIdx)?.kind).toBe("keyword")
    expect(tokens.find((t) => t.from === dataIdx)?.kind).toBe("identifier")
    expect(tokens.find((t) => t.from === actionIdx)?.kind).toBe("keyword")
  })

  it("supports incremental edits via applyEdit and keeps tokens on half-typed statements", () => {
    const doc = createSqlDocument(pgDialect, "SELECT id FROM users")
    doc.applyEdit(9, 9, ", name")
    expect(doc.text).toBe("SELECT id, name FROM users")
    expect(doc.tokens().some((t) => doc.text.slice(t.from, t.to) === "SELECT")).toBe(true)

    // Half-typed statement still produces tokens
    doc.applyEdit(doc.text.length, doc.text.length, " WHERE id = ")
    const tokens = doc.tokens()
    expect(tokens.some((t) => doc.text.slice(t.from, t.to) === "WHERE" && t.kind === "keyword")).toBe(
      true,
    )
  })
})

describe("sql-syntax statement splitting", () => {
  it("splits multiple PostgreSQL statements while ignoring semicolons in strings, comments, and $$ blocks", () => {
    const sql = [
      "SELECT 'a; b' AS x; -- comment; ignored",
      "CREATE FUNCTION f() RETURNS text AS $$ BEGIN RETURN 'x;y'; END; $$ LANGUAGE plpgsql;",
      "SELECT 2",
    ].join("\n")

    const doc = createSqlDocument(pgDialect, sql)
    const stmts = doc.statements()

    expect(stmts).toHaveLength(3)
    expect(stmts[0]?.text).toBe("SELECT 'a; b' AS x")
    expect(stmts[1]?.text).toContain("CREATE FUNCTION f()")
    expect(stmts[1]?.text).toContain("LANGUAGE plpgsql")
    expect(stmts[2]?.text).toBe("SELECT 2")

    // statementAt locates statement by offset
    const offsetInSecond = sql.indexOf("RETURN")
    expect(doc.statementAt(offsetInSecond)?.text).toBe(stmts[1]?.text)
  })

  it("splits multiple SQLite statements including bracket-quoted identifiers with semicolons", () => {
    const sql = "SELECT [a;b] FROM t; INSERT INTO t VALUES ('x;y'); DELETE FROM t"
    const doc = createSqlDocument(sqliteDialect, sql)
    const stmts = doc.statements()

    expect(stmts).toHaveLength(3)
    expect(stmts[0]?.text).toBe("SELECT [a;b] FROM t")
    expect(stmts[1]?.text).toBe("INSERT INTO t VALUES ('x;y')")
    expect(stmts[2]?.text).toBe("DELETE FROM t")
  })
})

describe("sql-syntax statement kinds", () => {
  it("classifies PostgreSQL read, write, and unknown statements", () => {
    const cases: Array<[string, "read" | "write" | "unknown"]> = [
      ["SELECT * FROM users", "read"],
      ["WITH active AS (SELECT * FROM users) SELECT * FROM active", "read"],
      ["EXPLAIN SELECT * FROM users", "read"],
      ["SHOW search_path", "read"],
      ["VALUES (1, 2)", "read"],
      ["INSERT INTO users VALUES (1)", "write"],
      ["UPDATE users SET name = 'a'", "write"],
      ["DELETE FROM users", "write"],
      ["CREATE TABLE t (id int)", "write"],
      ["DROP TABLE t", "write"],
      ["ALTER TABLE t ADD COLUMN x int", "write"],
      ["TRUNCATE TABLE t", "write"],
      ["WITH d AS (DELETE FROM users RETURNING *) SELECT * FROM d", "write"],
      ["EXPLAIN ANALYZE DELETE FROM users", "write"],
      ["FOOBAR something", "unknown"],
    ]

    for (const [sql, expected] of cases) {
      const doc = createSqlDocument(pgDialect, sql)
      expect(doc.statements()[0]?.kind, sql).toBe(expected)
    }
  })

  it("classifies SQLite read and write statements including PRAGMA", () => {
    const cases: Array<[string, "read" | "write" | "unknown"]> = [
      ["SELECT 1", "read"],
      ["PRAGMA table_info(users)", "read"],
      ["PRAGMA busy_timeout = 5000", "write"],
      ["REPLACE INTO users VALUES (1, 'a')", "write"],
      ["VACUUM", "write"],
    ]

    for (const [sql, expected] of cases) {
      const doc = createSqlDocument(sqliteDialect, sql)
      expect(doc.statements()[0]?.kind, sql).toBe(expected)
    }
  })

  it("provides token-based completion context and highlighting for other dialects", () => {
    const doc = createSqlDocument(standardDialect, "SELECT id FROM us")
    expect(doc.tokens().some((t) => t.kind === "keyword")).toBe(true)
    const ctx = doc.completionContext(doc.text.length)
    expect(ctx).toMatchObject({ prefix: "us", tables: true, columns: false })
    expect(doc.errors(0)).toEqual([])
  })

  it("handles EXPLAIN (ANALYZE) parens, SQLite CREATE TRIGGER BEGIN...END, tagged dollar quotes, and incremental parity", () => {
    const explainWrite = createSqlDocument(pgDialect, "EXPLAIN (ANALYZE, BUFFERS) DELETE FROM users")
    expect(explainWrite.statements()[0]?.kind).toBe("write")
    expect(explainWrite.tokens().some((t) => explainWrite.text.slice(t.from, t.to) === "(" && t.kind === "punctuation")).toBe(true)

    const explainRead = createSqlDocument(pgDialect, "EXPLAIN (ANALYZE) SELECT * FROM users")
    expect(explainRead.statements()[0]?.kind).toBe("read")

    const triggerSql =
      "CREATE TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO l VALUES (1); END; SELECT 1"
    const triggerDoc = createSqlDocument(sqliteDialect, triggerSql)
    const triggerStmts = triggerDoc.statements()
    expect(triggerStmts).toHaveLength(2)
    expect(triggerStmts[0]?.text).toBe(
      "CREATE TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO l VALUES (1); END",
    )
    expect(triggerStmts[0]?.kind).toBe("write")
    expect(triggerStmts[1]?.text).toBe("SELECT 1")
    expect(triggerStmts[1]?.kind).toBe("read")

    const taggedDollar = createSqlDocument(pgDialect, "SELECT $tag$a;b$tag$; SELECT 2")
    expect(taggedDollar.statements()).toHaveLength(2)

    // Incremental edits match a fresh parse identically
    const inc = createSqlDocument(pgDialect, "SELECT id FROM users")
    inc.applyEdit(9, 9, ", name")
    inc.applyEdit(inc.text.length, inc.text.length, "; DELETE FROM logs WHERE id = 1")
    inc.applyEdit(0, 6, "SELECT DISTINCT")
    const fresh = createSqlDocument(pgDialect, inc.text)
    expect(inc.tokens()).toEqual(fresh.tokens())
    expect(inc.statements()).toEqual(fresh.statements())
  })

  it("handles CASE inside CREATE TRIGGER, PostgreSQL BEGIN ATOMIC, PRAGMA(arg), SELECT INTO, and WITH replace()", () => {
    // 1. Trigger with CASE ... END inside BEGIN ... END
    const triggerCase =
      "CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE b SET x = CASE WHEN 1 THEN 1 END; END; SELECT 1"
    const triggerDoc = createSqlDocument(sqliteDialect, triggerCase)
    expect(triggerDoc.statements()).toHaveLength(2)
    expect(triggerDoc.statements()[0]?.text).toBe(
      "CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE b SET x = CASE WHEN 1 THEN 1 END; END",
    )
    expect(triggerDoc.statements()[1]?.text).toBe("SELECT 1")

    // 2. PostgreSQL BEGIN ATOMIC function body
    const atomicFn =
      "CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END; SELECT 3"
    const atomicDoc = createSqlDocument(pgDialect, atomicFn)
    expect(atomicDoc.statements()).toHaveLength(2)
    expect(atomicDoc.statements()[0]?.text).toBe(
      "CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END",
    )
    expect(atomicDoc.statements()[1]?.text).toBe("SELECT 3")

    // 3. PRAGMA name(arg) setter is write, introspection pragma is read
    expect(createSqlDocument(sqliteDialect, "PRAGMA journal_mode(WAL)").statements()[0]?.kind).toBe(
      "write",
    )
    expect(createSqlDocument(sqliteDialect, "PRAGMA user_version(5)").statements()[0]?.kind).toBe(
      "write",
    )
    expect(createSqlDocument(sqliteDialect, "PRAGMA table_info(users)").statements()[0]?.kind).toBe(
      "read",
    )

    // 4. PostgreSQL SELECT ... INTO is write
    expect(
      createSqlDocument(pgDialect, "SELECT * INTO new_table FROM users").statements()[0]?.kind,
    ).toBe("write")

    // 5. WITH containing replace() function call is still read
    expect(
      createSqlDocument(
        pgDialect,
        "WITH c AS (SELECT replace(name, 'a', 'b') FROM users) SELECT * FROM c",
      ).statements()[0]?.kind,
    ).toBe("read")
  })
})
