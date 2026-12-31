import { existsSync } from "node:fs"
import {
  DuckDBInstance,
  DuckDBInstanceCache,
  type DuckDBConnection,
  type DuckDBResult,
  type DuckDBType,
} from "@duckdb/node-api"
import {
  createDriverError,
  throwIfCancelled,
  type Column,
  type QueryHandle,
  type Row,
  type Session,
  type TransactionState,
} from "@rowhound/driver-api"
import { writeDuckDbBackup } from "./backup.ts"
import { toDuckDbError } from "./errors.ts"
import { createIntrospector } from "./introspect.ts"
import { columnTypeName, encodeDuckDbValue, toParameter } from "./values.ts"

// DuckDB's values for these. Its JavaScript has them only if its library was there at startup.
const CHANGED_ROWS = 1
const QUERY_RESULT = 3
const TRANSACTION_STATEMENT = 10

const INTERRUPT_INTERVAL_MS = 10
const CLOSED_BY_NEXT_QUERY = "Result closed because another query started on this session"

/** Sessions that are closing. Their file stays open until they are done. */
const closing = new Set<Promise<void>>()

export async function createDatabaseFile(path: string): Promise<void> {
  if (existsSync(path)) {
    throw createDriverError("other", `A file already exists at ${path}`)
  }
  try {
    const instance = await DuckDBInstance.create(path)
    instance.closeSync()
  } catch (error) {
    throw toDuckDbError(error)
  }
}

/**
 * Opens the file, or joins the sessions that have it open. DuckDB opens a file in one mode only,
 * so a read-only session may get a file that is open for writing; `writable` tells.
 */
async function openFile(
  path: string,
  readOnly: boolean,
): Promise<{ instance: DuckDBInstance; writable: boolean }> {
  const open = async (writable: boolean) => ({
    instance: await DuckDBInstanceCache.singleton.getOrCreateInstance(path, {
      access_mode: writable ? "READ_WRITE" : "READ_ONLY",
    }),
    writable,
  })
  const isOtherMode = (error: unknown) =>
    error instanceof Error && error.message.includes("different configuration")
  try {
    return await open(!readOnly).catch(async (error) => {
      if (!isOtherMode(error)) throw error
      await Promise.all(closing)
      return open(!readOnly)
    })
  } catch (error) {
    if (!isOtherMode(error)) throw toDuckDbError(error)
    if (readOnly) {
      return open(true).catch((failure) => {
        throw toDuckDbError(failure)
      })
    }
    throw createDriverError(
      "busy",
      "This file is open read-only in another connection. DuckDB cannot open it for writing at the same time, so close that connection first.",
    )
  }
}

export async function openSession(path: string, readOnly: boolean): Promise<Session> {
  const { instance, writable } = await openFile(path, readOnly)
  let connection: DuckDBConnection
  try {
    connection = await instance.connect()
    await connection.run("SET errors_as_json = true")
  } catch (error) {
    instance.closeSync()
    throw toDuckDbError(error)
  }

  /** The end of the last operation. A connection can do one at a time. */
  let last: Promise<unknown> = Promise.resolve()
  let running: object | null = null
  let closed = false
  /** Closes the result that still has rows. DuckDB runs no other statement before that. */
  let closeResult: (() => void) | null = null
  let transactionState: TransactionState = "idle"
  let transactionMayHaveChanged = false

  function enqueue<T>(owner: object, operation: () => Promise<T>): Promise<T> {
    const result = last.then(async () => {
      if (closed) throw createDriverError("connection-lost", "Session is closed")
      running = owner
      try {
        return await operation()
      } finally {
        running = null
      }
    })
    last = result.catch(() => undefined)
    return result
  }

  /** Stops what `isRunning` says. DuckDB ignores an interrupt that comes between two of its steps. */
  async function interruptWhile(isRunning: () => boolean) {
    while (isRunning()) {
      connection.interrupt()
      await Bun.sleep(INTERRUPT_INTERVAL_MS)
    }
  }

  /** Runs `use` once no result is open. */
  function useConnection<T>(use: (connection: DuckDBConnection) => Promise<T>): Promise<T> {
    return enqueue({}, async () => {
      closeResult?.()
      try {
        return await use(connection)
      } catch (error) {
        throw toDuckDbError(error)
      }
    })
  }

  function execute(sql: string, params?: unknown[]): QueryHandle {
    let started: Promise<void> | null = null
    let columns: Column[] = []
    let types: DuckDBType[] = []
    let rowsAffected: number | null = null
    let result: DuckDBResult | null = null
    let rows: Row[] = []
    let stopped: string | null = null

    const finish = () => {
      if (!result) return
      result.closeSync()
      result = null
      closeResult = null
    }

    const fail = (error: unknown) => {
      finish()
      transactionMayHaveChanged = true
      return toDuckDbError(error, sql)
    }

    const throwIfStopped = () => {
      if (stopped) throw createDriverError("cancelled", stopped)
    }

    async function run() {
      throwIfStopped()
      closeResult?.()
      try {
        const statements = await connection.extractStatements(sql)
        for (let index = 0; index < statements.count; index++) {
          throwIfStopped()
          const statement = await statements.prepare(index)
          try {
            if (statement.statementType === TRANSACTION_STATEMENT) transactionMayHaveChanged = true
            if (index < statements.count - 1) {
              await statement.run()
              continue
            }
            if (params?.length) statement.bind(params.map(toParameter))
            result = await statement.stream()
          } finally {
            statement.destroySync()
          }
        }
        if (!result) return
        if (result.returnType !== QUERY_RESULT) {
          if (result.returnType === CHANGED_ROWS) rowsAffected = result.rowsChanged
          finish()
          return
        }
        types = result.columnTypes()
        columns = result
          .columnNames()
          .map((name, index) => ({ name, type: columnTypeName(types[index]!) }))
        closeResult = () => {
          stopped = CLOSED_BY_NEXT_QUERY
          rows = []
          finish()
        }
      } catch (error) {
        throw fail(error)
      }
    }

    const start = () => (started ??= enqueue(handle, run))

    const handle: QueryHandle = {
      async columns() {
        await start()
        return columns
      },
      async fetch(maxRows) {
        await start()
        return enqueue(handle, async () => {
          throwIfStopped()
          const limit = Math.max(1, maxRows)
          try {
            while (result && rows.length < limit) {
              const chunk = await result.fetchChunk()
              throwIfStopped()
              if (!chunk || chunk.rowCount === 0) {
                finish()
              } else {
                for (const row of chunk.getRows()) {
                  rows.push(row.map((value, index) => encodeDuckDbValue(value, types[index]!)))
                }
              }
            }
          } catch (error) {
            throw fail(error)
          }
          return rows.length > 0 ? rows.splice(0, limit) : null
        })
      },
      async rowsAffected() {
        await start()
        return rowsAffected
      },
    }
    cancels.set(handle, async () => {
      stopped ??= "Query cancelled"
      if (running === handle) await interruptWhile(() => running === handle)
      else finish()
    })
    return handle
  }

  const cancels = new WeakMap<QueryHandle, () => Promise<void>>()

  return {
    introspect: createIntrospector(useConnection),

    execute(sql, params) {
      if (readOnly && writable) {
        throw createDriverError(
          "busy",
          "This file is open for writing in another connection. DuckDB cannot open it read-only at the same time, so Rowhound does not run statements on this connection. Close the other connection first, then connect again.",
        )
      }
      return execute(sql, params)
    },

    async cancel(handle) {
      await cancels.get(handle)?.()
    },

    async transaction() {
      // DuckDB has no way to ask, but a transaction keeps its number and other statements get one
      // each. An unfinished result blocks this, so then the answer waits.
      if (!transactionMayHaveChanged || closeResult) return transactionState
      return useConnection(async () => {
        const transactionId = async () =>
          String((await (await connection.run("SELECT txid_current()")).getRows())[0]![0])
        try {
          transactionState = (await transactionId()) === (await transactionId()) ? "open" : "idle"
        } catch (error) {
          if (!/transaction is aborted/i.test(String(error))) throw error
          transactionState = "failed"
        }
        transactionMayHaveChanged = false
        return transactionState
      })
    },

    async backup(options, control) {
      let done = false
      const stop = () => void interruptWhile(() => !done)
      control.signal.addEventListener("abort", stop)
      try {
        return await useConnection((connection) => writeDuckDbBackup(connection, options, control))
      } catch (error) {
        throwIfCancelled(control.signal)
        throw error
      } finally {
        done = true
        control.signal.removeEventListener("abort", stop)
      }
    },

    extras: {
      syntaxError: {
        label: "Syntax error",
        /** The error that DuckDB's parser finds in `sql`, or null. Runs nothing. */
        run: (sql) =>
          useConnection(async () => {
            try {
              await connection.extractStatements(sql)
              return null
            } catch (error) {
              return toDuckDbError(error, sql)
            }
          }),
      },
    },

    async close() {
      if (closed) return
      closed = true
      const done = (async () => {
        await interruptWhile(() => running !== null)
        await last
        closeResult?.()
        connection.closeSync()
        instance.closeSync()
      })()
      closing.add(done)
      try {
        await done
      } finally {
        closing.delete(done)
      }
    },
  }
}
