# Writing a Rowhound Driver

Rowhound never touches a database from the UI process. Every open database
session runs inside its own Bun Worker, and `@rowhound/driver-api` owns the
Worker message protocol, session caps, SSH tunnel routing, and streaming file
exports. As a driver author, you only implement plain TypeScript interfaces
and expose a two-line Worker entry point.

## Package Layout

Create a workspace package under `packages/driver-<id>/`:

```text
packages/driver-<id>/
  package.json          exports "." and "./worker"
  src/
    index.ts            Driver implementation
    worker.ts           serveDriver(myDriver)
  test/
    driver-<id>.test.ts unit tests + conformance suite
```

In `package.json`, expose both the driver module and its Worker entry so the
app can import `@rowhound/driver-<id>/worker?worker&inline`:

```json
{
  "name": "@rowhound/driver-example",
  "private": true,
  "type": "module",
  "exports": {
    ".": "./src/index.ts",
    "./worker": "./src/worker.ts"
  },
  "dependencies": {
    "@rowhound/driver-api": "workspace:*"
  }
}
```

And `src/worker.ts` is always two lines:

```ts
import { serveDriver } from "@rowhound/driver-api"
import { exampleDriver } from "./index.ts"

serveDriver(exampleDriver)
```

---

## The Driver Interface

All types live in `@rowhound/driver-api` (`packages/driver-api/src/types.ts`):

- **`Driver`** describes the database, its connection form (`connectionFields`),
  which fields are secrets (`secretFields`), optional `network` fields for SSH
  tunneling, optional `parseUrl`, its `Dialect`, and `connect(config, secrets, { readOnly })`.
  A driver whose databases are files may also have `createDatabase(path)`, which
  creates an empty database and rejects when a file already exists at `path`.
  `connect` must not create a missing file.
- **`Session`** represents one open database connection:
  - `introspect`: lists schemas, objects (`table`, `view`, `materialized-view`),
    and table/view details (`columns`, `indexes`, `constraints`). Generating data
    relies on `generated` (the database makes the values) and `enumValues` of a
    column, and on the `definition` of a check. Diagrams use the foreign keys,
    with `referencedSchema` for a table in another schema.
  - `execute(sql, params?)`: returns a lazy `QueryHandle`.
  - `cancel?(handle)`: optional cooperative query cancellation. If omitted,
    `DriverConnection` terminates the Worker and reconnects automatically.
  - `transaction?()`: optional transaction state (`"idle" | "open" | "failed"`).
  - `extras?`: database-specific actions such as `"explain"`. The Zova driver has
    one extra for all of Zova's own features (`packages/driver-zova/src/tools.ts`),
    which the app's Zova view calls with `zovaCall`.
  - `backup?(options, control)`: optional. Writes the database, or the part in
    `options.scope`, to an SQL file. Use `writeBackupFile` or `replaceFile`, which
    leave no unfinished file behind, report progress through
    `control.onProgress`, and stop when `control.signal` aborts. Return a warning
    for each thing that is not in the file. `DriverConnection` runs it in a
    read-only session of its own.
  - `import?(options, control)`: optional. Runs an SQL file. Use `importSql`,
    which splits the file into statements, handles the transaction and errors,
    reports progress and stops when `control.signal` aborts. `DriverConnection`
    runs it in a session of its own and refuses read-only connections.
  - `close()`: releases all statements and closes the connection cleanly.
- **`QueryHandle`** streams results in batches:
  - `columns()` returns `Column[]` (`name`, `type`, optional `nullable`).
  - `fetch(maxRows)` returns the next batch of `Row[]`, or `null` once exhausted.
  - `rowsAffected()` returns the affected row count for writes, or `null`.
- **`DriverError`** categorizes every failure with a `kind`:
  `"connection-lost" | "auth" | "tls" | "busy" | "syntax" | "cancelled" | "other"`,
  plus `message` and optional 1-based `position` for syntax errors.
- **`Dialect`** is plain data (`base`, `keywords`, `reservedKeywords`, `types`,
  `identifierQuotes`, `dollarQuotedStrings`, `quoteIdentifier`) so drivers do
  not depend on Rowhound's SQL parser.

---

## Value Encoding

Rows cross the Worker boundary as `CellValue[]` — a small tagged union defined
in `@rowhound/driver-api`:

| `kind` | `value` | Notes |
| --- | --- | --- |
| `"null"` | *(none)* | SQL `NULL` |
| `"integer"` | `number \| string` | Encoded as a decimal string outside `Number.MIN_SAFE_INTEGER..Number.MAX_SAFE_INTEGER` |
| `"float"` | `number` | IEEE-754 floating-point values |
| `"text"` | `string` | Text and stringified types |
| `"bytes"` | `Uint8Array` | Binary / `BLOB` / `bytea` |
| `"boolean"` | `boolean` | Native booleans |
| `"json"` | `unknown` | Structured JSON values |
| `"date"` / `"time"` / `"datetime"` | `string` | ISO-8601 text |

Use the exported `encodeValue(raw)` helper for standard JS/Bun values (`null`,
`number`, `bigint`, `string`, `Uint8Array`, `ArrayBuffer`, `boolean`, `Date`,
plain objects). Make sure your underlying database client returns 64-bit
integers as `bigint` (for example `{ safeIntegers: true }` in `bun:sqlite` or
`types: { bigint: postgres.BigInt }` in `postgres`) so large integers do not
lose precision before `encodeValue` runs.

---

## Conformance Suite

Every driver must pass `runDriverConformance(driver, fixture)` exported from
`@rowhound/driver-api`. The suite checks seven behaviors through
`DriverConnection` and real Workers:

1. **Types:** round-trip encoding of `null`, integers, unsafe 64-bit integers,
   floats, text, bytes, and booleans.
2. **Streaming:** 100,000 rows streamed in batches of 1,000 without buffering the
   entire result set in the app.
3. **Cancel:** cancelling a long-running query finishes in under 1 second and
   leaves the session usable afterward.
4. **Introspection:** `schemas()`, `objects()`, and `describe()` return tables,
   views, columns, indexes, and foreign keys.
5. **Sessions:** two sessions on the same connection run independently, and an
   uncommitted transaction in one is invisible to the other until committed.
6. **Transaction status:** `transaction()` transitions through `"idle"`,
   `"open"`, optional `"failed"`, and back to `"idle"`.
7. **Lost connections:** a broken Worker/connection is reported with
   `kind: "connection-lost"` and never silently retried.

See `packages/driver-sqlite/test/conformance.test.ts` for a complete fixture.

---

## Worked Example: SQLite and PostgreSQL

### File-based driver (`packages/driver-sqlite`)

`sqliteDriver` uses Bun's built-in `bun:sqlite`:

- **Safe 64-bit integers & read-only:** opens with
  `new Database(path, { readonly: true, safeIntegers: true })` when
  `options.readOnly` is true, and `{ create: true, safeIntegers: true }`
  otherwise. It sets `PRAGMA busy_timeout` without ever changing the file's
  `journal_mode`.
- **Streaming:** uses `stmt.iterate(...params)` for unique column names (and
  falls back to positional `stmt.values(...params)` when a query has duplicate
  column names like `SELECT a.id, b.id`). All active statements are tracked and
  finalized in `session.close()`.
- **Introspection:** queries `PRAGMA database_list`, `sqlite_schema`,
  `PRAGMA table_info`, `PRAGMA index_list`/`index_info`, and
  `PRAGMA foreign_key_list`.
- **Cancellation:** omits `session.cancel`, so `DriverConnection` automatically
  terminates the Worker and reconnects when the user cancels a query.
- **Dialect:** `{ base: "sqlite", identifierQuotes: '`"[', quoteIdentifier }`.

### One Worker for all sessions (`packages/driver-duckdb`)

DuckDB lets a program open a file only once. A Worker per session, as for the
other drivers, would open it again and fail. Its `worker.ts` calls
`serveSharedDriver` instead of `serveDriver`, and the app passes its Worker
through `shareWorker`, so all sessions run in one Worker. The driver therefore
implements `session.cancel`: ending the Worker would end every other session.

### Network, TLS, and Secrets (`packages/driver-postgres`)

For networked databases, declare `network` and `secretFields` on the `Driver`:

```ts
export const postgresDriver: Driver = {
  id: "postgres",
  displayName: "PostgreSQL",
  network: { hostField: "host", portField: "port" },
  secretFields: ["password", "sslkeypassphrase"],
  parseUrl: parsePostgresUrl,
  connectionFields: [
    { name: "host", label: "Host", kind: "text", defaultValue: "localhost" },
    { name: "port", label: "Port", kind: "number", defaultValue: "5432" },
    { name: "database", label: "Database", kind: "text", required: true },
    { name: "user", label: "User", kind: "text", required: true },
    { name: "password", label: "Password", kind: "password" },
    {
      name: "sslmode",
      label: "SSL mode",
      kind: "select",
      defaultValue: "prefer",
      options: ["disable", "allow", "prefer", "require", "verify-ca", "verify-full"],
    },
    { name: "sslrootcert", label: "CA certificate file", kind: "file" },
    { name: "sslcert", label: "Client certificate file", kind: "file" },
    { name: "sslkey", label: "Client key file", kind: "file" },
    { name: "sslkeypassphrase", label: "Client key passphrase", kind: "password" },
  ],
  dialect: postgresDialect,
  connect: /* ... */,
}
```

- Setting `network: { hostField: "host", portField: "port" }` lets
  `DriverConnection` transparently route sessions through an SSH tunnel by
  rewriting `config.host` to `"127.0.0.1"` and `config.port` to the tunnel's
  ephemeral local port.
- Fields listed in `secretFields` are stored in the OS credential store and
  passed in the `secrets` argument of `connect()`, never persisted in plain
  config files or query history.
- Implementing `session.cancel(handle)` (via `pendingQuery.cancel()` in
  `postgres`) lets the host cancel queries cooperatively without restarting the
  Worker.
- Implementing `parseUrl(url)` enables pasting `postgres://` / `postgresql://`
  URIs directly into the connection manager.
