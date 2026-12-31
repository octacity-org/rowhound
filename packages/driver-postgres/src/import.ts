import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import type postgres from "postgres"
import type { ImportRunner } from "@rowhound/driver-api"
import {
  mapPostgresError,
  mapTransactionStatus,
  readQueryConnection,
  type PgConnectionStatusRef,
} from "./index.ts"

export function postgresImportRunner(reserved: postgres.ReservedSql<{ bigint: bigint }>): ImportRunner {
  let connection: PgConnectionStatusRef | undefined
  let stop: (() => Promise<void>) | null = null

  /** One round trip to the server, where `Session.execute` needs several to page through rows. */
  const query = async <T>(sql: string, use: (query: postgres.PendingQuery<postgres.Row[]>) => Promise<T>) => {
    const pending = reserved.unsafe(sql).simple()
    stop = async () => pending.cancel()
    try {
      return await use(pending)
    } catch (error) {
      const { where } = error as { where?: string }
      const mapped = mapPostgresError(error)
      // Says which of the rows is wrong.
      throw where?.startsWith("COPY ")
        ? { ...mapped, message: `${mapped.message} (${where.split("\n", 1)[0]})` }
        : mapped
    } finally {
      stop = null
      connection = readQueryConnection(pending) ?? connection
    }
  }

  return {
    run: (sql) =>
      query(sql, async (pending) => {
        await pending
      }),
    copy: (sql, data) =>
      query(sql, async (pending) => {
        const rows = await pending.writable()
        // Now that the query is a stream, its own cancel() would never settle.
        stop = async () => void rows.destroy(new Error("Import stopped"))
        await pipeline(Readable.from(data), rows)
      }),
    async cancel() {
      await stop?.()
    },
    transaction: async () => mapTransactionStatus(connection?.status),
  }
}
