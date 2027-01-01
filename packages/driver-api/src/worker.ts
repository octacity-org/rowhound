import { exportQueryHandle } from "./export.ts"
import { generateData } from "./generate.ts"
import type { WorkerMessageTarget, WorkerRequest, WorkerResponse } from "./protocol.ts"
import { createDriverError, toDriverError, type Driver, type QueryHandle, type Session } from "./types.ts"

export function serveDriver(driver: Driver, target: WorkerMessageTarget = globalThis as unknown as WorkerMessageTarget): () => void {
  let session: Session | null = null
  const queries = new Map<number, QueryHandle>()
  const cancelledQueries = new Set<number>()
  let task: { controller: AbortController; done: Promise<unknown> } | null = null

  const send = (response: WorkerResponse) => {
    target.postMessage(response)
  }

  /** Runs a backup, an import or data generation, which `cancel-task` and `close` stop. */
  const runTask = async <T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    if (!session) {
      throw createDriverError("connection-lost", "Session is not connected")
    }
    const controller = new AbortController()
    const running = run(controller.signal)
    task = { controller, done: running.catch(() => undefined) }
    try {
      return await running
    } finally {
      task = null
    }
  }

  const handleMessage = async (event: { data: unknown }) => {
    const request = event.data as WorkerRequest
    if (!request || typeof request !== "object" || typeof request.id !== "number") {
      return
    }

    try {
      switch (request.type) {
        case "connect": {
          if (session) {
            await session.close()
            queries.clear()
          }
          session = await driver.connect(request.config, request.secrets, {
            readOnly: request.readOnly,
          })
          send({
            id: request.id,
            ok: true,
            result: {
              type: "connect",
              supportsCancel: typeof session.cancel === "function",
              supportsTransaction: typeof session.transaction === "function",
              extras: session.extras ? Object.keys(session.extras) : [],
            },
          })
          return
        }

        case "execute": {
          if (!session) {
            throw createDriverError("connection-lost", "Session is not connected")
          }
          const handle = session.execute(request.sql, request.params, request.options)
          // Request numbers go on counting when a cancel replaces the Worker, so an
          // old handle never reaches a newer query.
          const queryId = request.id
          queries.set(queryId, handle)
          send({
            id: request.id,
            ok: true,
            result: {
              type: "execute",
              queryId,
            },
          })
          return
        }

        case "columns": {
          const handle = queries.get(request.queryId)
          if (!handle) {
            send({ id: request.id, ok: true, result: { type: "columns", columns: [] } })
            return
          }
          const columns = await handle.columns()
          send({ id: request.id, ok: true, result: { type: "columns", columns } })
          return
        }

        case "rowsAffected": {
          const handle = queries.get(request.queryId)
          if (!handle) {
            send({ id: request.id, ok: true, result: { type: "rowsAffected", rowsAffected: null } })
            return
          }
          const rowsAffected = await handle.rowsAffected()
          send({ id: request.id, ok: true, result: { type: "rowsAffected", rowsAffected } })
          return
        }

        case "fetch": {
          const handle = queries.get(request.queryId)
          if (!handle) {
            send({
              id: request.id,
              ok: true,
              result: { type: "fetch", rows: null },
            })
            return
          }
          const rows = await handle.fetch(request.maxRows)
          if (rows === null) {
            queries.delete(request.queryId)
          }
          send({
            id: request.id,
            ok: true,
            result: { type: "fetch", rows },
          })
          return
        }

        case "cancel": {
          if (!session) {
            throw createDriverError("connection-lost", "Session is not connected")
          }
          cancelledQueries.add(request.queryId)
          const handle = queries.get(request.queryId)
          if (handle && session.cancel) {
            await session.cancel(handle)
          }
          queries.delete(request.queryId)
          send({
            id: request.id,
            ok: true,
            result: { type: "cancel" },
          })
          return
        }

        case "introspect": {
          if (!session) {
            throw createDriverError("connection-lost", "Session is not connected")
          }
          const req = request.request
          const value =
            req.op === "schemas"
              ? await session.introspect.schemas()
              : req.op === "objects"
                ? await session.introspect.objects(req.schema)
                : await session.introspect.describe(req.schema, req.name)
          send({
            id: request.id,
            ok: true,
            result: { type: "introspect", value },
          })
          return
        }

        case "transaction": {
          if (!session) {
            throw createDriverError("connection-lost", "Session is not connected")
          }
          const state = session.transaction ? await session.transaction() : null
          send({
            id: request.id,
            ok: true,
            result: { type: "transaction", state },
          })
          return
        }

        case "extra": {
          if (!session) {
            throw createDriverError("connection-lost", "Session is not connected")
          }
          const extra = session.extras?.[request.name]
          if (!extra) {
            throw createDriverError("other", `Unknown extra: ${request.name}`)
          }
          const value = await extra.run(request.sql)
          send({
            id: request.id,
            ok: true,
            result: { type: "extra", value },
          })
          return
        }

        case "export": {
          const handle = queries.get(request.queryId) ?? null
          if (!handle && !request.fetched?.complete) {
            throw createDriverError("other", `Query handle ${request.queryId} is not open`)
          }
          try {
            const exported = await exportQueryHandle(
              handle,
              {
                format: request.format,
                destinationPath: request.destinationPath,
                batchSize: request.batchSize,
                fetched: request.fetched,
                onProgress: (rowsWritten) => {
                  send({ id: request.id, event: "export-progress", rowsWritten })
                },
              },
              () => cancelledQueries.has(request.queryId),
            )
            send({
              id: request.id,
              ok: true,
              result: {
                type: "export",
                rowsWritten: exported.rowsWritten,
                destinationPath: exported.destinationPath,
                format: exported.format,
              },
            })
          } finally {
            queries.delete(request.queryId)
            cancelledQueries.delete(request.queryId)
          }
          return
        }

        case "backup": {
          if (session && !session.backup) {
            throw createDriverError("other", `${driver.displayName} has no backup`)
          }
          const backup = await runTask((signal) =>
            session!.backup!(request.options, {
              onProgress(progress) {
                send({ id: request.id, event: "backup-progress", progress })
              },
              signal,
            }),
          )
          send({ id: request.id, ok: true, result: { type: "backup", backup } })
          return
        }

        case "import": {
          if (session && !session.import) {
            throw createDriverError("other", `${driver.displayName} has no import`)
          }
          const imported = await runTask((signal) =>
            session!.import!(request.options, {
              onProgress(progress) {
                send({ id: request.id, event: "import-progress", progress })
              },
              signal,
            }),
          )
          send({ id: request.id, ok: true, result: { type: "import", import: imported } })
          return
        }

        case "generate": {
          const generated = await runTask((signal) =>
            generateData(session!, driver.dialect, request.options, {
              onProgress(progress) {
                send({ id: request.id, event: "generate-progress", progress })
              },
              signal,
            }),
          )
          send({ id: request.id, ok: true, result: { type: "generate", generated } })
          return
        }

        case "cancel-task": {
          task?.controller.abort()
          send({ id: request.id, ok: true, result: { type: "cancel-task" } })
          return
        }

        case "close": {
          if (task) {
            task.controller.abort()
            await task.done
          }
          queries.clear()
          cancelledQueries.clear()
          if (session) {
            const current = session
            session = null
            await current.close()
          }
          send({
            id: request.id,
            ok: true,
            result: { type: "close" },
          })
          return
        }
      }
    } catch (error) {
      send({
        id: request.id,
        ok: false,
        error: toDriverError(error),
      })
    }
  }

  target.addEventListener("message", handleMessage)
  return () => {
    target.removeEventListener("message", handleMessage)
  }
}
