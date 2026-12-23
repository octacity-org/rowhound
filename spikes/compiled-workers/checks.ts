// Spike #3: Rowhound's database Workers inside a `bun build --compile` executable.
//
//   bun build.ts
//   SPIKE_PG_URL=postgres://user:password@host:port/db SPIKE_RESULTS=results.json ./dist/checks
//
// Run the executable from another folder, ideally on another computer: anything it still needs from
// the checkout then fails. Without SPIKE_PG_URL the PostgreSQL checks are skipped.
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DriverConnection, type WorkerLike } from "../../packages/driver-api/src/index.ts"
// @ts-expect-error Vite `?worker&inline` virtual module
import SqliteWorker from "../../packages/driver-sqlite/src/worker.ts?worker&inline"
// @ts-expect-error Vite `?worker&inline` virtual module
import PostgresWorker from "../../packages/driver-postgres/src/worker.ts?worker&inline"
// @ts-expect-error Vite `?worker&inline` virtual module
import ZovaWorker from "../../packages/driver-zova/src/worker.ts?worker&inline"
import { zovaDriver } from "../../packages/driver-zova/src/index.ts"

const PG_URL = Bun.env.SPIKE_PG_URL
const work = mkdtempSync(join(tmpdir(), "rowhound-spike3-"))
const results: { check: string; ok: boolean; outcome: string }[] = []
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`
const since = (start: number) => `${Math.round(performance.now() - start)} ms`

async function check(name: string, run: () => Promise<string>) {
  let result
  try {
    result = { check: name, ok: true, outcome: await run() }
  } catch (error) {
    const message = (error as { message?: string })?.message ?? String(error)
    result = { check: name, ok: false, outcome: message }
  }
  results.push(result)
  console.log(`${result.ok ? "ok  " : "FAIL"} ${name}: ${result.outcome}`)
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function connect(createWorker: () => WorkerLike, config: Record<string, string>, secrets = {}) {
  return new DriverConnection({ createWorker, config, secrets, maxSessions: 32 })
}

async function scalar(connection: DriverConnection, sql: string) {
  const session = await connection.openSession()
  try {
    const rows = await (await session.execute(sql)).fetch(1)
    const cell = rows?.[0]?.[0]
    return cell && "value" in cell ? String(cell.value) : undefined
  } finally {
    await session.close()
  }
}

/** Cores this process keeps busy, measured over half a second. */
async function busyCores() {
  const before = process.cpuUsage()
  const start = performance.now()
  await Bun.sleep(500)
  const used = process.cpuUsage(before)
  return (used.user + used.system) / 1000 / (performance.now() - start)
}

/** On macOS, boot.js ends the process, because this runs in a Worker. */
function exit(code: number) {
  if (Bun.isMainThread) process.exit(code)
  postMessage(code)
}

const NUMBERS = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c)"
const ENDLESS: Record<string, string> = {
  read: `${NUMBERS} SELECT max(x) FROM c`,
  write: `INSERT INTO t ${NUMBERS} SELECT x FROM c`,
}

const files = [
  {
    name: "SQLite",
    extension: "sqlite",
    create: () => new SqliteWorker() as WorkerLike,
    async createFile(path: string) {
      new Database(path, { create: true }).close()
    },
  },
  {
    name: "Zova",
    extension: "zova",
    create: () => new ZovaWorker() as WorkerLike,
    createFile: (path: string) => zovaDriver.createDatabase!(path),
  },
]
const fileConfig = (path: string) => ({ path, busyTimeout: "2000", readOnly: "false" })

/** Makes a file whose table t holds three rows. */
async function prepare({ name, extension, create, createFile }: (typeof files)[number], purpose: string) {
  const path = join(work, `${name}-${purpose}.${extension}`)
  await createFile(path)
  const connection = connect(create, fileConfig(path))
  const session = await connection.openSession()
  await (await session.execute("CREATE TABLE t(a)")).fetch(1)
  await (await session.execute("INSERT INTO t VALUES (1), (2), (3)")).fetch(1)
  await session.close()
  return { path, connection }
}

/** Runs in a process of its own: a query that survives its Worker would disturb other checks. */
async function terminate(file: (typeof files)[number], what: string) {
  const { path, connection } = await prepare(file, what)
  const worker = file.create()
  const session = await connect(() => worker, fileConfig(path)).openSession()
  session
    .execute(ENDLESS[what]!)
    .then((query) => query.fetch(1))
    .catch(() => undefined)
  await Bun.sleep(300)
  const during = await busyCores()
  assert(during > 0.4, `the query was not running (${during.toFixed(2)} cores)`)
  const start = performance.now()
  ;(worker as unknown as Worker).terminate()
  let after = await busyCores()
  while (after > 0.4 && performance.now() - start < 3000) after = await busyCores()
  const stopped = after <= 0.4
  const cpu = stopped
    ? `stopped within ${since(start)}`
    : `still using ${after.toFixed(2)} cores after 3 s`
  // A surviving write keeps the file locked. A stopped one must leave only the committed rows.
  const outcome = await connection
    .openSession()
    .then(async (session) => {
      await (await session.execute("INSERT INTO t VALUES (4)")).fetch(1)
      const integrity = await scalar(connection, "PRAGMA integrity_check")
      const count = await scalar(connection, "SELECT count(*) FROM t")
      return `${cpu}; the next write works, integrity_check ${integrity}, ${count} rows`
    })
    .catch((error) => `${cpu}; the next write fails: ${error.message}`)
  assert(stopped && outcome.endsWith("integrity_check ok, 4 rows"), outcome)
  return outcome
}

// Passed in the environment: a Worker in a compiled executable does not get the arguments.
if (Bun.env.SPIKE_TERMINATE) {
  const [name, what] = Bun.env.SPIKE_TERMINATE.split(" ")
  const outcome = await terminate(files.find((file) => file.name === name)!, what!).then(
    (message) => ({ message, code: 0 }),
    (error) => ({ message: error.message, code: 1 }),
  )
  console.log(outcome.message)
  rmSync(work, { recursive: true, force: true })
  exit(outcome.code)
  await new Promise(() => {})
}

for (const file of files) {
  await check(`${file.name}: Worker starts and queries`, async () => {
    const start = performance.now()
    const { connection } = await prepare(file, "basic")
    const count = await scalar(connection, "SELECT count(*) FROM t")
    assert(count === "3", `count(*) is ${count}`)
    return `3 rows written and read, ${since(start)}`
  })
  await check(`${file.name}: memory of idle sessions`, async () => {
    const { connection } = await prepare(file, "memory")
    Bun.gc(true)
    await Bun.sleep(300)
    const base = process.memoryUsage().rss
    const sessions = []
    for (let i = 0; i < 16; i++) sessions.push(await connection.openSession())
    await Bun.sleep(300)
    const each = (process.memoryUsage().rss - base) / sessions.length
    for (const session of sessions) await session.close()
    return `${mb(each)} per session, averaged over 16`
  })
}

if (PG_URL) {
  const url = new URL(PG_URL)
  const config = {
    host: url.hostname,
    port: url.port || "5432",
    database: url.pathname.slice(1),
    user: decodeURIComponent(url.username),
    sslmode: "disable",
  }
  const secrets = { password: decodeURIComponent(url.password) }
  const postgres = connect(() => new PostgresWorker() as WorkerLike, config, secrets)
  await check("PostgreSQL: stream 1 million rows in batches of 500", async () => {
    const session = await postgres.openSession()
    const base = process.memoryUsage().rss
    let peak = base
    const start = performance.now()
    const query = await session.execute(
      "SELECT i AS id, 'customer ' || i AS name, i * 1.5 AS total FROM generate_series(1, 1000000) i",
    )
    let count = 0
    for (let rows = await query.fetch(500); rows && rows.length > 0; rows = await query.fetch(500)) {
      count += rows.length
      peak = Math.max(peak, process.memoryUsage().rss)
    }
    const outcome = `${count} rows in ${since(start)}, peak memory +${mb(peak - base)}`
    await session.close()
    assert(count === 1_000_000, outcome)
    return outcome
  })
  await check("PostgreSQL: cancel a long query", async () => {
    const session = await postgres.openSession()
    const query = await session.execute("SELECT pg_sleep(30)")
    const fetched = query.fetch(1).then(
      () => "finished",
      (error) => error.kind,
    )
    await Bun.sleep(300)
    const start = performance.now()
    await query.cancel()
    const kind = await fetched
    const outcome = `ended as "${kind}" after ${since(start)}`
    assert(kind === "cancelled", outcome)
    const rows = await (await session.execute("SELECT 1 AS one")).fetch(1)
    assert(rows?.length === 1, "the session is unusable afterwards")
    await session.close()
    return `${outcome}; the session still works`
  })
}

await Promise.all(
  files.flatMap((file) =>
    Object.keys(ENDLESS).map((what) =>
      check(`${file.name}: terminate during an endless ${what}`, async () => {
        const child = Bun.spawn([process.execPath], {
          env: { ...Bun.env, SPIKE_TERMINATE: `${file.name} ${what}` },
        })
        const outcome = (await new Response(child.stdout).text()).trim()
        assert((await child.exited) === 0, outcome)
        return outcome
      }),
    ),
  ),
)

rmSync(work, { recursive: true, force: true })
const output = Bun.env.SPIKE_RESULTS
if (output) {
  const platform = `${process.platform}-${process.arch}`
  writeFileSync(output, `${JSON.stringify({ platform, bun: Bun.version, results }, null, 2)}\n`)
}
exit(results.every((result) => result.ok) ? 0 : 1)
