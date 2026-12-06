import { DriverConnection } from "./host.ts"
import type { WorkerLike } from "./protocol.ts"
import type { CellValue, Driver, DriverError } from "./types.ts"

export interface ConformanceTypeCase {
  name: string
  sql: string
  expected: CellValue
}

export interface ConformanceFixture {
  setup(): Promise<{
    config: Record<string, string>
    secrets: Record<string, string>
    createWorker: () => WorkerLike
    cleanup?: () => Promise<void>
  }>
  sql: {
    typeCases: ConformanceTypeCase[]
    stream100k: string
    slowQuery: string
    setupIntrospection: string[]
    expectedSchema: string
    expectedObjects: Array<{ name: string; kind: "table" | "view" }>
    expectedTable: {
      name: string
      columns: string[]
      indexName?: string
      foreignKeyColumn?: string
    }
    setupTransactionTable: string | string[]
    insertTxRow: (id: number) => string
    selectTxCount: string
    beginTransaction: string
    commitTransaction: string
    rollbackTransaction: string
    failTransaction?: string
  }
  simulateConnectionLost?: (worker: WorkerLike) => void
}

export interface ConformanceCheckResult {
  name:
    | "types"
    | "streaming"
    | "cancel"
    | "introspection"
    | "sessions"
    | "transaction"
    | "connection-lost"
  passed: boolean
  durationMs: number
  error?: string
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Conformance assertion failed: ${message}`)
  }
}

function cellValuesEqual(actual: CellValue | undefined, expected: CellValue): boolean {
  if (!actual || actual.kind !== expected.kind) return false
  switch (expected.kind) {
    case "null":
      return true
    case "bytes": {
      if (actual.kind !== "bytes") return false
      if (actual.value.length !== expected.value.length) return false
      for (let i = 0; i < expected.value.length; i++) {
        if (actual.value[i] !== expected.value[i]) return false
      }
      return true
    }
    case "json":
      return JSON.stringify((actual as { value: unknown }).value) === JSON.stringify(expected.value)
    default:
      return (actual as { value: unknown }).value === expected.value
  }
}

function extractIntegerValue(cell: CellValue | undefined): number {
  assert(cell && cell.kind === "integer", `Expected integer cell, got ${JSON.stringify(cell)}`)
  return Number(cell.value)
}

export async function runDriverConformance(
  driver: Driver,
  fixture: ConformanceFixture,
): Promise<ConformanceCheckResult[]> {
  assert(typeof driver.id === "string" && driver.id.length > 0, "driver.id must be non-empty")
  assert(
    typeof driver.dialect?.quoteIdentifier === "function",
    "driver.dialect.quoteIdentifier must be a function",
  )

  const results: ConformanceCheckResult[] = []

  const runCheck = async (
    name: ConformanceCheckResult["name"],
    fn: () => Promise<void>,
  ): Promise<void> => {
    const started = performance.now()
    try {
      await fn()
      results.push({ name, passed: true, durationMs: performance.now() - started })
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : typeof error === "object" && error !== null && "message" in error
            ? `${(error as DriverError).kind ?? "error"}: ${(error as DriverError).message}`
            : String(error)
      results.push({ name, passed: false, durationMs: performance.now() - started, error: message })
      throw new Error(`[${driver.id}] conformance check "${name}" failed: ${message}`)
    }
  }

  // 1. Types round-trip
  await runCheck("types", async () => {
    const env = await fixture.setup()
    const conn = new DriverConnection({
      createWorker: env.createWorker,
      config: env.config,
      secrets: env.secrets,
    })
    try {
      const session = await conn.openSession()
      for (const tc of fixture.sql.typeCases) {
        const handle = await session.execute(tc.sql)
        const rows = await handle.fetch(1)
        assert(rows && rows.length === 1, `typeCase "${tc.name}" returned no rows`)
        const actual = rows[0]?.[0]
        assert(
          cellValuesEqual(actual, tc.expected),
          `typeCase "${tc.name}" mismatch: expected ${JSON.stringify(tc.expected)}, got ${JSON.stringify(actual)}`,
        )
      }
    } finally {
      await conn.close()
      await env.cleanup?.()
    }
  })

  // 2. Streaming 100k rows in batches
  await runCheck("streaming", async () => {
    const env = await fixture.setup()
    const conn = new DriverConnection({
      createWorker: env.createWorker,
      config: env.config,
      secrets: env.secrets,
    })
    try {
      const session = await conn.openSession()
      const handle = await session.execute(fixture.sql.stream100k)
      const batchSize = 1000
      let total = 0
      let batches = 0
      while (true) {
        const rows = await handle.fetch(batchSize)
        if (rows === null) break
        assert(
          rows.length > 0 && rows.length <= batchSize,
          `Expected batch size in 1..${batchSize}, got ${rows.length}`,
        )
        total += rows.length
        batches += 1
      }
      assert(total === 100_000, `Expected 100,000 streamed rows, got ${total}`)
      assert(batches >= 100, `Expected at least 100 batches, got ${batches}`)
    } finally {
      await conn.close()
      await env.cleanup?.()
    }
  })

  // 3. Cancel within 1 second
  await runCheck("cancel", async () => {
    const env = await fixture.setup()
    const conn = new DriverConnection({
      createWorker: env.createWorker,
      config: env.config,
      secrets: env.secrets,
    })
    try {
      const session = await conn.openSession()
      const handle = await session.execute(fixture.sql.slowQuery)
      let rejectedKind: string | null = null
      const fetchPromise = handle.fetch(10).catch((err) => {
        rejectedKind = (err as DriverError)?.kind ?? null
        return null
      })
      // Give the worker a brief moment to start executing the slow query
      await new Promise((resolve) => setTimeout(resolve, 25))
      const cancelStart = performance.now()
      await handle.cancel()
      await fetchPromise
      const elapsed = performance.now() - cancelStart
      assert(
        rejectedKind === "cancelled",
        `Expected cancelled error kind, got ${String(rejectedKind)}`,
      )
      assert(elapsed < 1000, `Expected cancel within 1000ms, took ${Math.round(elapsed)}ms`)

      // Session should remain usable after cancel
      const probe = await session.execute(fixture.sql.typeCases[0]?.sql ?? "SELECT 1")
      const probeRows = await probe.fetch(1)
      assert(probeRows && probeRows.length === 1, "Session was not usable after cancel")
    } finally {
      await conn.close()
      await env.cleanup?.()
    }
  })

  // 4. Introspection
  await runCheck("introspection", async () => {
    const env = await fixture.setup()
    const conn = new DriverConnection({
      createWorker: env.createWorker,
      config: env.config,
      secrets: env.secrets,
    })
    try {
      const session = await conn.openSession()
      for (const ddl of fixture.sql.setupIntrospection) {
        const h = await session.execute(ddl)
        await h.rowsAffected()
      }

      const meta = await conn.metadata()
      const schemas = await meta.introspect.schemas()
      assert(
        schemas.includes(fixture.sql.expectedSchema),
        `Expected schema "${fixture.sql.expectedSchema}" in ${JSON.stringify(schemas)}`,
      )

      const objects = await meta.introspect.objects(fixture.sql.expectedSchema)
      for (const expectedObj of fixture.sql.expectedObjects) {
        assert(
          objects.some((o) => o.name === expectedObj.name && o.kind === expectedObj.kind),
          `Expected object ${expectedObj.kind} "${expectedObj.name}" in ${JSON.stringify(objects)}`,
        )
      }

      const detail = await meta.introspect.describe(
        fixture.sql.expectedSchema,
        fixture.sql.expectedTable.name,
      )
      const colNames = detail.columns.map((c) => c.name)
      for (const expectedCol of fixture.sql.expectedTable.columns) {
        assert(
          colNames.includes(expectedCol),
          `Expected column "${expectedCol}" in ${JSON.stringify(colNames)}`,
        )
      }
      if (fixture.sql.expectedTable.indexName) {
        assert(
          detail.indexes.some((idx) => idx.name === fixture.sql.expectedTable.indexName),
          `Expected index "${fixture.sql.expectedTable.indexName}" in ${JSON.stringify(detail.indexes)}`,
        )
      }
      if (fixture.sql.expectedTable.foreignKeyColumn) {
        assert(
          detail.constraints.some(
            (c) =>
              c.kind === "foreign-key" &&
              c.columns.includes(fixture.sql.expectedTable.foreignKeyColumn!),
          ),
          `Expected foreign-key on "${fixture.sql.expectedTable.foreignKeyColumn}" in ${JSON.stringify(detail.constraints)}`,
        )
      }
    } finally {
      await conn.close()
      await env.cleanup?.()
    }
  })

  // 5. Independent sessions & transaction isolation
  await runCheck("sessions", async () => {
    const env = await fixture.setup()
    const conn = new DriverConnection({
      createWorker: env.createWorker,
      config: env.config,
      secrets: env.secrets,
    })
    try {
      const s1 = await conn.openSession()
      const s2 = await conn.openSession()

      const setupStmts = Array.isArray(fixture.sql.setupTransactionTable)
        ? fixture.sql.setupTransactionTable
        : [fixture.sql.setupTransactionTable]
      for (const stmt of setupStmts) {
        await (await s1.execute(stmt)).rowsAffected()
      }
      await (await s1.execute(fixture.sql.beginTransaction)).rowsAffected()
      await (await s1.execute(fixture.sql.insertTxRow(1))).rowsAffected()

      // Uncommitted insert in s1 must be invisible to s2
      const beforeCommit = await s2.execute(fixture.sql.selectTxCount)
      const beforeRows = await beforeCommit.fetch(10)
      const countBefore = extractIntegerValue(beforeRows?.[0]?.[0])
      while ((await beforeCommit.fetch(10)) !== null) {
        // exhaust cursor so read lock is released before s1 commits
      }
      assert(countBefore === 0, `Expected 0 rows visible in s2 before commit, got ${countBefore}`)

      await (await s1.execute(fixture.sql.commitTransaction)).rowsAffected()

      // After commit, s2 sees the row
      const afterCommit = await s2.execute(fixture.sql.selectTxCount)
      const afterRows = await afterCommit.fetch(10)
      const countAfter = extractIntegerValue(afterRows?.[0]?.[0])
      while ((await afterCommit.fetch(10)) !== null) {
        // exhaust cursor
      }
      assert(countAfter === 1, `Expected 1 row visible in s2 after commit, got ${countAfter}`)
    } finally {
      await conn.close()
      await env.cleanup?.()
    }
  })

  // 6. Transaction status
  await runCheck("transaction", async () => {
    const env = await fixture.setup()
    const conn = new DriverConnection({
      createWorker: env.createWorker,
      config: env.config,
      secrets: env.secrets,
    })
    try {
      const session = await conn.openSession()
      const initial = await session.transaction()
      if (initial === null) {
        // Driver does not implement transaction(); skip assertions.
        return
      }
      assert(initial === "idle", `Expected initial transaction state "idle", got "${initial}"`)

      await (await session.execute(fixture.sql.beginTransaction)).rowsAffected()
      const opened = await session.transaction()
      assert(opened === "open", `Expected transaction state "open" after BEGIN, got "${opened}"`)

      if (fixture.sql.failTransaction) {
        try {
          await (await session.execute(fixture.sql.failTransaction)).fetch(1)
        } catch {
          // expected error inside transaction
        }
        const failed = await session.transaction()
        assert(
          failed === "failed",
          `Expected transaction state "failed" after error, got "${failed}"`,
        )
      }

      await (await session.execute(fixture.sql.rollbackTransaction)).rowsAffected()
      const rolledBack = await session.transaction()
      assert(
        rolledBack === "idle",
        `Expected transaction state "idle" after ROLLBACK, got "${rolledBack}"`,
      )
    } finally {
      await conn.close()
      await env.cleanup?.()
    }
  })

  // 7. Lost connections reported as connection-lost
  await runCheck("connection-lost", async () => {
    const env = await fixture.setup()
    let capturedWorker: WorkerLike | null = null
    let lostReported: DriverError | null = null
    const errorListeners = new Set<(event: { message?: string; error?: unknown }) => void>()

    const conn = new DriverConnection({
      createWorker: () => {
        const inner = env.createWorker()
        const wrapped: WorkerLike = {
          postMessage: (msg) => inner.postMessage(msg),
          terminate: () => inner.terminate(),
          addEventListener(type, listener) {
            if (type === "error") {
              errorListeners.add(listener)
            }
            inner.addEventListener(type, listener)
          },
          removeEventListener(type, listener) {
            if (type === "error") {
              errorListeners.delete(listener)
            }
            inner.removeEventListener(type, listener)
          },
        }
        capturedWorker = wrapped
        return wrapped
      },
      config: env.config,
      secrets: env.secrets,
      onConnectionLost: (_session, error) => {
        lostReported = error
      },
    })
    try {
      const session = await conn.openSession()
      const worker = capturedWorker as WorkerLike | null
      assert(worker !== null, "Expected Worker to be created")

      if (fixture.simulateConnectionLost) {
        fixture.simulateConnectionLost(worker)
      } else {
        worker.terminate()
        for (const listener of errorListeners) {
          listener({ message: "Simulated worker crash" })
        }
      }

      let caughtKind: string | null = null
      try {
        await session.execute(fixture.sql.typeCases[0]?.sql ?? "SELECT 1")
      } catch (err) {
        caughtKind = (err as DriverError)?.kind ?? null
      }
      assert(
        caughtKind === "connection-lost",
        `Expected connection-lost after disconnect, got ${String(caughtKind)}`,
      )
      assert(
        lostReported !== null && (lostReported as DriverError).kind === "connection-lost",
        "Expected onConnectionLost callback to receive connection-lost",
      )
    } finally {
      await conn.close()
      await env.cleanup?.()
    }
  })

  return results
}
