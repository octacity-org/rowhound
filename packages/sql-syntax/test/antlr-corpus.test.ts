import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { parsePostgreSQL, parseSQLite } from "../src/antlr.ts"

interface PgCorpusFixture {
  source: string
  branch: string
  commit: string
  path: string
  counts: Record<string, number>
  statements: Array<{ file: string; line: number; sql: string }>
}

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const PG_CORPUS = JSON.parse(
  readFileSync(join(TEST_DIR, "fixtures", "pg17-regress-corpus.json"), "utf8"),
) as PgCorpusFixture

const PG_BY_FILE = new Map<string, Array<{ line: number; sql: string }>>()
for (const entry of PG_CORPUS.statements) {
  let list = PG_BY_FILE.get(entry.file)
  if (!list) {
    list = []
    PG_BY_FILE.set(entry.file, list)
  }
  list.push({ line: entry.line, sql: entry.sql })
}

/**
 * Valid SQLite statements taken from SQLite's official syntax documentation
 * (https://www.sqlite.org/lang.html, SQLite 3.47+). Each entry cites its
 * documentation page.
 */
const SQLITE_CORPUS: Array<{ doc: string; name: string; sql: string }> = [
  {
    doc: "lang_select.html",
    name: "SELECT with bracket-quoted identifier, ORDER BY, LIMIT/OFFSET",
    sql: 'SELECT id, [full name], "email" FROM users WHERE active = 1 ORDER BY id DESC LIMIT 25 OFFSET 5;',
  },
  {
    doc: "lang_with.html",
    name: "recursive CTE generating integers 1..100",
    sql: `
      WITH RECURSIVE cnt(x) AS (
        VALUES(1)
        UNION ALL
        SELECT x + 1 FROM cnt WHERE x < 100
      )
      SELECT x FROM cnt;
    `,
  },
  {
    doc: "lang_with.html",
    name: "MATERIALIZED and NOT MATERIALIZED CTEs",
    sql: `
      WITH a AS MATERIALIZED (SELECT 1 AS x),
           b AS NOT MATERIALIZED (SELECT x + 1 AS y FROM a)
      SELECT y FROM b;
    `,
  },
  {
    doc: "windowfunctions.html",
    name: "window functions with frame EXCLUDE and FILTER",
    sql: `
      SELECT
        a,
        b,
        sum(b) OVER (ORDER BY a ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING EXCLUDE CURRENT ROW),
        count(*) FILTER (WHERE b > 0) OVER (PARTITION BY a)
      FROM t1;
    `,
  },
  {
    doc: "lang_upsert.html",
    name: "INSERT ... ON CONFLICT DO UPDATE (UPSERT) with RETURNING",
    sql: `
      INSERT INTO vocabulary(word) VALUES('jovial')
      ON CONFLICT(word) DO UPDATE SET count = count + 1
      RETURNING word, count;
    `,
  },
  {
    doc: "lang_insert.html",
    name: "INSERT OR REPLACE",
    sql: "INSERT OR REPLACE INTO kv(k, v) VALUES ('theme', 'dark');",
  },
  {
    doc: "lang_update.html",
    name: "UPDATE ... FROM ... RETURNING",
    sql: `
      UPDATE inventory
      SET quantity = quantity - daily.amt
      FROM (SELECT sum(quantity) AS amt, itemId FROM sales GROUP BY 2) AS daily
      WHERE inventory.itemId = daily.itemId
      RETURNING inventory.itemId, inventory.quantity;
    `,
  },
  {
    doc: "lang_returning.html",
    name: "DELETE ... RETURNING",
    sql: "DELETE FROM sessions WHERE expires_at < unixepoch() RETURNING id;",
  },
  {
    doc: "withoutrowid.html / gencol.html",
    name: "CREATE TABLE with GENERATED ALWAYS AS and WITHOUT ROWID",
    sql: `
      CREATE TABLE IF NOT EXISTS wordcount(
        word TEXT PRIMARY KEY,
        cnt INTEGER NOT NULL DEFAULT 0,
        doubled INTEGER GENERATED ALWAYS AS (cnt * 2) STORED
      ) WITHOUT ROWID;
    `,
  },
  {
    doc: "stricttables.html",
    name: "CREATE TABLE ... STRICT",
    sql: `
      CREATE TABLE items (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        weight REAL
      ) STRICT;
    `,
  },
  {
    doc: "lang_createtrigger.html",
    name: "CREATE TRIGGER with WHEN and BEGIN ...; END;",
    sql: `
      CREATE TRIGGER update_customer_address
      UPDATE OF address ON customers
      WHEN OLD.address IS NOT NEW.address
      BEGIN
        UPDATE orders SET address = NEW.address WHERE customer_name = OLD.name;
      END;
    `,
  },
  {
    doc: "partialindex.html",
    name: "CREATE UNIQUE INDEX partial and expression",
    sql: "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(lower(email)) WHERE deleted_at IS NULL;",
  },
  {
    doc: "lang_createview.html / lang_dropview.html",
    name: "CREATE TEMP VIEW and DROP VIEW",
    sql: `
      CREATE TEMP VIEW active_users AS SELECT id, email FROM users WHERE active = 1;
      DROP VIEW IF EXISTS active_users;
    `,
  },
  {
    doc: "lang_altertable.html",
    name: "ALTER TABLE RENAME / ADD / RENAME COLUMN / DROP COLUMN",
    sql: `
      ALTER TABLE old_users RENAME TO users;
      ALTER TABLE users ADD COLUMN nickname TEXT;
      ALTER TABLE users RENAME COLUMN nickname TO handle;
      ALTER TABLE users DROP COLUMN handle;
    `,
  },
  {
    doc: "pragma.html",
    name: "PRAGMA assignments and function calls",
    sql: `
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA table_info('users');
    `,
  },
  {
    doc: "lang_transaction.html / lang_savepoint.html",
    name: "BEGIN IMMEDIATE, SAVEPOINT, ROLLBACK TO, RELEASE, COMMIT",
    sql: `
      BEGIN IMMEDIATE TRANSACTION;
      SAVEPOINT s1;
      UPDATE counters SET n = n + 1;
      ROLLBACK TRANSACTION TO SAVEPOINT s1;
      RELEASE SAVEPOINT s1;
      COMMIT TRANSACTION;
    `,
  },
  {
    doc: "eqp.html / lang_attach.html / lang_vacuum.html",
    name: "EXPLAIN QUERY PLAN, ATTACH, DETACH, ANALYZE, VACUUM",
    sql: `
      EXPLAIN QUERY PLAN SELECT * FROM users WHERE id = 1;
      ATTACH DATABASE 'archive.db' AS arch;
      DETACH DATABASE arch;
      ANALYZE;
      VACUUM;
    `,
  },
  {
    doc: "json1.html",
    name: "JSON extract operators -> and ->>",
    sql: "SELECT data -> 'user' ->> 'name' AS name FROM events WHERE data ->> 'type' = 'click';",
  },
  {
    doc: "lang_select.html / lang_expr.html",
    name: "compound SELECT (UNION, EXCEPT) with GLOB and LIKE ESCAPE",
    sql: `
      SELECT name FROM a WHERE name GLOB 'foo*'
      UNION
      SELECT name FROM b WHERE name NOT LIKE '%bar%' ESCAPE '\\'
      EXCEPT
      SELECT name FROM c;
    `,
  },
]

describe(`ANTLR PostgreSQL parser corpus (PostgreSQL ${PG_CORPUS.branch} @ ${PG_CORPUS.commit.slice(0, 10)})`, () => {
  for (const [file, statements] of PG_BY_FILE) {
    it(`parses all ${statements.length} valid statements from src/test/regress/sql/${file}`, () => {
      const failures: Array<{ line: number; message: string; sql: string }> = []
      for (const stmt of statements) {
        const result = parsePostgreSQL(stmt.sql)
        if (result.errors.length > 0) {
          failures.push({
            line: stmt.line,
            message: result.errors[0]!.message,
            sql: stmt.sql.replace(/\s+/g, " ").slice(0, 120),
          })
        }
      }
      expect(failures).toEqual([])
    })
  }

  it("uses fast SLL stage for standard PostgreSQL queries", () => {
    const result = parsePostgreSQL("SELECT id, name FROM users WHERE id = 1;")
    expect(result.errors).toEqual([])
    expect(result.stage).toBe("SLL")
  })

  it("rejects invalid MERGE WHEN NOT MATCHED action combinations", () => {
    const invalidMergeCases = [
      "MERGE INTO target t USING source s ON t.tid = s.sid WHEN NOT MATCHED THEN DELETE;",
      "MERGE INTO target t USING source s ON t.tid = s.sid WHEN NOT MATCHED BY TARGET THEN UPDATE SET balance = 0;",
      "MERGE INTO target t USING source s ON t.tid = s.sid WHEN NOT MATCHED BY SOURCE THEN INSERT VALUES (1, 2);",
    ]
    for (const sql of invalidMergeCases) {
      const result = parsePostgreSQL(sql)
      expect(result.errors.length, `expected syntax error for: ${sql}`).toBeGreaterThan(0)
    }
  })

  it("reports syntax errors with positions for invalid PostgreSQL", () => {
    const result = parsePostgreSQL("SELECT * FORM users;")
    expect(result.errors.length).toBeGreaterThan(0)
    expect(result.stage).toBe("LL")
    expect(result.errors[0]!.from).toBeGreaterThanOrEqual(0)
    expect(result.errors[0]!.to).toBeGreaterThanOrEqual(result.errors[0]!.from)
    expect(result.errors[0]!.message.length).toBeGreaterThan(0)
  })
})

describe("ANTLR SQLite parser corpus (SQLite 3.47+ syntax docs)", () => {
  for (const entry of SQLITE_CORPUS) {
    it(`parses valid SQLite (${entry.doc}): ${entry.name}`, () => {
      const result = parseSQLite(entry.sql)
      expect(result.errors).toEqual([])
    })
  }

  it("uses fast SLL stage for standard SQLite queries", () => {
    const result = parseSQLite("SELECT id, name FROM users WHERE id = 1;")
    expect(result.errors).toEqual([])
    expect(result.stage).toBe("SLL")
  })

  it("reports syntax errors with positions for invalid SQLite", () => {
    const result = parseSQLite("SELECT * FORM users;")
    expect(result.errors.length).toBeGreaterThan(0)
    expect(result.stage).toBe("LL")
    expect(result.errors[0]!.from).toBeGreaterThanOrEqual(0)
    expect(result.errors[0]!.to).toBeGreaterThanOrEqual(result.errors[0]!.from)
    expect(result.errors[0]!.message.length).toBeGreaterThan(0)
  })
})
