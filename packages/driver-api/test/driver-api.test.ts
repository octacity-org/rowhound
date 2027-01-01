import { describe, expect, test } from "bun:test"
import {
  DriverConnection,
  encodeValue,
  serveDriver,
  serveSharedDriver,
  shareWorker,
  type Column,
  type Driver,
  type DriverError,
  type QueryHandle,
  type Row,
  type Session,
  type WorkerLike,
  type WorkerMessageTarget,
} from "../src/index.ts"

/**
 * In-memory Worker pair for deterministic host/worker protocol tests.
 */
function createInMemoryWorker(
  driver: Driver,
  serve: typeof serveDriver = serveDriver,
): {
  worker: WorkerLike
  crash: (message?: string) => void
  terminated: () => boolean
} {
  let isTerminated = false
  const hostListeners = new Set<(event: { data: unknown }) => void>()
  const hostErrorListeners = new Set<(event: { message?: string; error?: unknown }) => void>()
  const workerListeners = new Set<(event: { data: unknown }) => void>()

  const workerTarget: WorkerMessageTarget = {
    postMessage(message: unknown) {
      if (isTerminated) return
      queueMicrotask(() => {
        if (isTerminated) return
        for (const fn of hostListeners) fn({ data: message })
      })
    },
    addEventListener(type, listener) {
      if (type === "message") workerListeners.add(listener)
    },
    removeEventListener(type, listener) {
      if (type === "message") workerListeners.delete(listener)
    },
  }

  serve(driver, workerTarget)

  const worker: WorkerLike = {
    postMessage(message: unknown) {
      if (isTerminated) return
      queueMicrotask(() => {
        if (isTerminated) return
        for (const fn of workerListeners) fn({ data: message })
      })
    },
    terminate() {
      isTerminated = true
      hostListeners.clear()
      hostErrorListeners.clear()
      workerListeners.clear()
    },
    addEventListener(type, listener) {
      if (type === "message") {
        hostListeners.add(listener as (event: { data: unknown }) => void)
      } else if (type === "error") {
        hostErrorListeners.add(listener as (event: { message?: string; error?: unknown }) => void)
      }
    },
    removeEventListener(type, listener) {
      if (type === "message") {
        hostListeners.delete(listener as (event: { data: unknown }) => void)
      } else if (type === "error") {
        hostErrorListeners.delete(listener as (event: { message?: string; error?: unknown }) => void)
      }
    },
  }

  return {
    worker,
    crash(message = "worker crashed") {
      isTerminated = true
      for (const fn of hostErrorListeners) fn({ message })
    },
    terminated: () => isTerminated,
  }
}

function createFakeDriver(options?: {
  supportsCancel?: boolean
  onExecute?: (sql: string) => void
}): Driver {
  return {
    id: "fake",
    displayName: "Fake DB",
    connectionFields: [{ name: "path", label: "Path", kind: "text", required: true }],
    dialect: {
      base: "standard",
      quoteIdentifier: (name) => `"${name.replaceAll('"', '""')}"`,
    },
    async connect() {
      const session: Session = {
        introspect: {
          async schemas() {
            return ["main"]
          },
          async objects(schema) {
            return [{ schema, name: "users", kind: "table" }]
          },
          async describe(_schema, _name) {
            return {
              columns: [{ name: "id", type: "INTEGER", nullable: false, primaryKey: true }],
              indexes: [{ name: "users_pkey", columns: ["id"], unique: true }],
              constraints: [{ name: "users_pkey", kind: "primary-key", columns: ["id"] }],
            }
          },
        },
        execute(sql: string): QueryHandle {
          options?.onExecute?.(sql)
          if (sql === "HANG") {
            let rejectFetch: ((err: DriverError) => void) | null = null
            const handle: QueryHandle = {
              async columns(): Promise<Column[]> {
                return [{ name: "x", type: "INT" }]
              },
              fetch(): Promise<Row[] | null> {
                return new Promise((_resolve, reject) => {
                  rejectFetch = reject
                })
              },
              async rowsAffected() {
                return null
              },
            }
            ;(handle as QueryHandle & { _cancel?: () => void })._cancel = () => {
              rejectFetch?.({ kind: "cancelled", message: "cancelled by driver" })
            }
            return handle
          }
          const rows: Row[] = [
            [encodeValue(1), encodeValue("alice")],
            [encodeValue(2), encodeValue("bob")],
            [encodeValue(3), encodeValue("carol")],
          ]
          let offset = 0
          return {
            async columns(): Promise<Column[]> {
              return [
                { name: "id", type: "INTEGER", nullable: false },
                { name: "name", type: "TEXT", nullable: true },
              ]
            },
            async fetch(maxRows: number): Promise<Row[] | null> {
              if (offset >= rows.length) return null
              const batch = rows.slice(offset, offset + maxRows)
              offset += batch.length
              return batch
            },
            async rowsAffected() {
              return null
            },
          }
        },
        ...(options?.supportsCancel
          ? {
              async cancel(handle: QueryHandle) {
                ;(handle as QueryHandle & { _cancel?: () => void })._cancel?.()
              },
            }
          : {}),
        async transaction() {
          return "idle"
        },
        async close() {},
      }
      return session
    },
  }
}

describe("encodeValue", () => {
  test("encodes null, safe/unsafe integers, floats, text, bytes, booleans, dates and JSON", () => {
    expect(encodeValue(null)).toEqual({ kind: "null" })
    expect(encodeValue(undefined)).toEqual({ kind: "null" })
    expect(encodeValue(42)).toEqual({ kind: "integer", value: 42 })
    expect(encodeValue(9007199254740993n)).toEqual({
      kind: "integer",
      value: "9007199254740993",
    })
    expect(encodeValue(3.14)).toEqual({ kind: "float", value: 3.14 })
    expect(encodeValue(1e300)).toEqual({ kind: "float", value: 1e300 })
    expect(encodeValue("hello")).toEqual({ kind: "text", value: "hello" })
    expect(encodeValue(new Uint8Array([1, 2, 3]))).toEqual({
      kind: "bytes",
      value: new Uint8Array([1, 2, 3]),
    })
    expect(encodeValue(true)).toEqual({ kind: "boolean", value: true })
    expect(encodeValue(new Date("2026-01-02T03:04:05.000Z"))).toEqual({
      kind: "datetime",
      value: "2026-01-02T03:04:05.000Z",
    })
    expect(encodeValue({ a: 1 })).toEqual({ kind: "json", value: { a: 1 } })
  })
})

describe("DriverConnection", () => {
  test("executes queries, delivers row batches, and introspects via metadata session", async () => {
    const driver = createFakeDriver()
    const connection = new DriverConnection({
      createWorker: () => createInMemoryWorker(driver).worker,
      config: { path: ":memory:" },
      secrets: {},
    })

    const session = await connection.openSession()
    const query = await session.execute("SELECT id, name FROM users")
    expect(await query.columns()).toEqual([
      { name: "id", type: "INTEGER", nullable: false },
      { name: "name", type: "TEXT", nullable: true },
    ])
    expect(await query.fetch(2)).toEqual([
      [{ kind: "integer", value: 1 }, { kind: "text", value: "alice" }],
      [{ kind: "integer", value: 2 }, { kind: "text", value: "bob" }],
    ])
    expect(await query.fetch(2)).toEqual([
      [{ kind: "integer", value: 3 }, { kind: "text", value: "carol" }],
    ])
    expect(await query.fetch(2)).toBeNull()

    const meta = await connection.metadata()
    expect(await meta.introspect.schemas()).toEqual(["main"])
    expect(await meta.introspect.objects("main")).toEqual([
      { schema: "main", name: "users", kind: "table" },
    ])
    const detail = await meta.introspect.describe("main", "users")
    expect(detail.columns[0]?.name).toBe("id")

    await connection.close()
  })

  test("gives a task the database to itself, and opens other sessions afterwards", async () => {
    let open = 0
    const connection = new DriverConnection({
      createWorker: () => {
        open += 1
        const { worker } = createInMemoryWorker(createFakeDriver())
        const terminate = worker.terminate.bind(worker)
        return { ...worker, terminate: () => (open -= 1, terminate()) }
      },
      config: {},
      secrets: {},
    })
    await connection.openSession()
    await connection.metadata()
    expect(open).toBe(2)

    let end = () => {}
    const running = connection.withSession(() => new Promise<void>((resolve) => (end = resolve)))
    await Bun.sleep(5)
    expect(() => connection.exclusive(async () => {})).toThrow("Another task")
    expect(open).toBe(3)
    end()
    await running

    const events: string[] = []
    const alone = connection.exclusive(async () => {
      events.push(`${open} open`)
      await Bun.sleep(5)
      events.push("done")
    })
    const later = connection.openSession().then(() => events.push("opened"))
    await Promise.all([alone, later])
    expect(events).toEqual(["1 open", "done", "opened"])
    await expect(connection.exclusive(async () => Promise.reject(new Error("no")))).rejects.toThrow("no")
    await connection.metadata()
    await connection.close()
    expect(open).toBe(0)
  })

  test("enforces maxSessions cap and keeps one metadata session separate", async () => {
    const driver = createFakeDriver()
    const connection = new DriverConnection({
      createWorker: () => createInMemoryWorker(driver).worker,
      config: {},
      secrets: {},
      maxSessions: 2,
    })

    const s1 = await connection.openSession()
    const s2 = await connection.openSession()
    // Metadata session is still available even at session cap
    const meta = await connection.metadata()
    expect(await meta.introspect.schemas()).toEqual(["main"])

    await expect(connection.openSession()).rejects.toMatchObject({
      kind: "busy",
    })

    await s1.close()
    await s2.close()

    // Concurrent openSession() calls cannot exceed maxSessions
    const results = await Promise.allSettled([
      connection.openSession(),
      connection.openSession(),
      connection.openSession(),
    ])
    const fulfilled = results.filter((r) => r.status === "fulfilled")
    const rejected = results.filter((r) => r.status === "rejected")
    expect(fulfilled).toHaveLength(2)
    expect(rejected).toHaveLength(1)
    await connection.close()
  })

  test("cancels via driver.cancel when supported", async () => {
    const driver = createFakeDriver({ supportsCancel: true })
    const handles: ReturnType<typeof createInMemoryWorker>[] = []
    const connection = new DriverConnection({
      createWorker: () => {
        const w = createInMemoryWorker(driver)
        handles.push(w)
        return w.worker
      },
      config: {},
      secrets: {},
    })

    const session = await connection.openSession()
    const query = await session.execute("HANG")
    const fetchPromise = query.fetch(10)
    await query.cancel()
    await expect(fetchPromise).rejects.toMatchObject({ kind: "cancelled" })
    // Worker was NOT terminated because driver supports cancel
    expect(handles[0]?.terminated()).toBe(false)

    await connection.close()
  })

  test("falls back to terminate-and-reconnect when driver has no cancel", async () => {
    const driver = createFakeDriver({ supportsCancel: false })
    const handles: ReturnType<typeof createInMemoryWorker>[] = []
    const connection = new DriverConnection({
      createWorker: () => {
        const w = createInMemoryWorker(driver)
        handles.push(w)
        return w.worker
      },
      config: {},
      secrets: {},
    })

    const session = await connection.openSession()
    const query = await session.execute("HANG")
    const fetchPromise = query.fetch(10)
    await query.cancel()
    await expect(fetchPromise).rejects.toMatchObject({ kind: "cancelled" })
    expect(handles[0]?.terminated()).toBe(true)
    expect(handles.length).toBe(2)

    // Session is usable again after reconnect
    const next = await session.execute("SELECT 1")
    expect(await next.fetch(1)).toHaveLength(1)

    await connection.close()
  })

  test("reports connection-lost on Worker crash and never retries statements", async () => {
    let executeCount = 0
    const driver = createFakeDriver({
      onExecute: () => {
        executeCount += 1
      },
    })
    const handles: ReturnType<typeof createInMemoryWorker>[] = []
    const connection = new DriverConnection({
      createWorker: () => {
        const w = createInMemoryWorker(driver)
        handles.push(w)
        return w.worker
      },
      config: {},
      secrets: {},
    })

    const session = await connection.openSession()
    const query = await session.execute("HANG")
    const fetchPromise = query.fetch(10)
    handles[0]?.crash("unexpected exit")
    await expect(fetchPromise).rejects.toMatchObject({ kind: "connection-lost" })
    expect(executeCount).toBe(1)

    await connection.close()
  })
})

describe("shareWorker", () => {
  function setup() {
    const base = createFakeDriver()
    const closed: string[] = []
    const driver: Driver = {
      ...base,
      async connect(config, secrets, options) {
        if (config.fail) throw { kind: "other", message: "cannot open" }
        const session = await base.connect(config, secrets, options)
        return {
          ...session,
          async close() {
            closed.push(config.name!)
          },
        }
      },
    }
    const workers: ReturnType<typeof createInMemoryWorker>[] = []
    const createWorker = shareWorker(() => {
      const created = createInMemoryWorker(driver, serveSharedDriver)
      workers.push(created)
      return created.worker
    })
    const lost: string[] = []
    const connect = (config: Record<string, string>) =>
      new DriverConnection({
        createWorker,
        config,
        secrets: {},
        onConnectionLost: () => lost.push(config.name!),
      })
    return { closed, connect, lost, workers }
  }

  test("runs the sessions of all connections in one Worker until the last one closes", async () => {
    const { closed, connect, workers } = setup()
    const a = connect({ name: "a" })
    const b = connect({ name: "b" })
    const [first, second] = await Promise.all([a.openSession(), b.openSession()])
    expect(workers).toHaveLength(1)

    const fromFirst = await first.execute("SELECT 1")
    const fromSecond = await second.execute("SELECT 1")
    expect(await fromFirst.fetch(1)).toEqual([[encodeValue(1), encodeValue("alice")]])
    expect(await fromSecond.fetch(2)).toHaveLength(2)

    await a.close()
    await Bun.sleep(1)
    expect(closed).toEqual(["a"])
    expect(workers[0]!.terminated()).toBe(false)
    expect(await fromSecond.fetch(5)).toHaveLength(1)

    await b.close()
    await Bun.sleep(1)
    expect(closed).toEqual(["a", "b"])
    expect(workers[0]!.terminated()).toBe(true)

    const again = connect({ name: "c" })
    await again.openSession()
    expect(workers).toHaveLength(2)
    await again.close()
  })

  test("ends the Worker after a failed connect, and closes a session that is dropped", async () => {
    const { closed, connect, workers } = setup()
    await expect(connect({ name: "x", fail: "yes" }).openSession()).rejects.toMatchObject({
      message: "cannot open",
    })
    await Bun.sleep(1)
    expect(workers[0]!.terminated()).toBe(true)

    const kept = connect({ name: "kept" })
    await kept.openSession()
    const dropped = await connect({ name: "dropped" }).openSession()
    dropped.markConnectionLost({ kind: "connection-lost", message: "gone" })
    await Bun.sleep(1)
    expect(closed).toEqual(["dropped"])
    expect(workers[1]!.terminated()).toBe(false)
    await kept.close()
  })

  test("reports a crashed Worker to every session and starts a new one", async () => {
    const { connect, lost, workers } = setup()
    await connect({ name: "a" }).openSession()
    await connect({ name: "b" }).openSession()
    workers[0]!.crash()
    expect(lost).toEqual(["a", "b"])

    await connect({ name: "c" }).openSession()
    expect(workers).toHaveLength(2)
  })
})
