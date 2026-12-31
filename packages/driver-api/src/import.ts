import { createReadStream } from "node:fs"
import { stat } from "node:fs/promises"
import { splitSql } from "./split-sql.ts"
import {
  createDriverError,
  toDriverError,
  type Dialect,
  type DriverError,
  type Session,
  type TransactionState,
} from "./types.ts"

const CHUNK_BYTES = 1 << 20
const PROGRESS_INTERVAL_MS = 100

export interface ImportOptions {
  sourcePath: string
  /**
   * `undo` runs the whole file in one transaction. `keep` runs it as it is, so what ran before an
   * error stays, and so do statements that cannot be in a transaction.
   */
  onError: "undo" | "keep"
}

export interface ImportProgress {
  statements: number
  bytesRead: number
  totalBytes: number
}

export interface ImportResult {
  statements: number
  warnings: string[]
}

/** How a driver reports on an import, and hears that it should stop. */
export interface ImportControl {
  onProgress(progress: ImportProgress): void
  signal: AbortSignal
}

/** How a driver runs the statements of an import, one at a time. */
export interface ImportRunner {
  run(sql: string): Promise<void>
  /** Runs a `COPY … FROM stdin` with these rows. */
  copy?(sql: string, data: AsyncIterable<string>): Promise<void>
  /** Stops what is running, if the database can. */
  cancel?(): Promise<void>
  transaction(): Promise<TransactionState>
}

export function sessionRunner(session: Pick<Session, "execute" | "cancel" | "transaction">): ImportRunner {
  let running: ReturnType<Session["execute"]> | null = null
  return {
    async run(sql) {
      running = session.execute(sql)
      try {
        while (await running.fetch(1000));
      } finally {
        running = null
      }
    },
    async cancel() {
      if (running) await session.cancel?.(running)
    },
    transaction: async () => (await session.transaction?.()) ?? "idle",
  }
}

/** An error of the file itself, or of one statement in it. */
function atLine(line: number, text: string, error: DriverError): DriverError {
  const before = error.position ? [...text].slice(0, error.position - 1) : []
  const errorLine = line + before.filter((character) => character === "\n").length
  return createDriverError(error.kind, `Line ${errorLine}: ${error.message}`)
}

async function* readText(path: string, onRead: (bytes: number) => void): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const decode = (bytes?: Uint8Array) => {
    try {
      return decoder.decode(bytes, { stream: bytes !== undefined })
    } catch {
      throw createDriverError("other", "The file is not UTF-8 text, so Rowhound cannot read it as SQL")
    }
  }
  for await (const bytes of createReadStream(path, { highWaterMark: CHUNK_BYTES })) {
    onRead(bytes.length)
    yield decode(bytes)
  }
  yield decode()
}

/** Runs the statements of a file, and ends every transaction that this starts. */
export async function importSql(
  runner: ImportRunner,
  dialect: Dialect,
  { sourcePath, onError }: ImportOptions,
  { onProgress, signal }: ImportControl,
): Promise<ImportResult> {
  const undo = onError === "undo"
  const progress: ImportProgress = { statements: 0, bytesRead: 0, totalBytes: 0 }
  let began = false
  let finishing = false
  let reported = -Infinity
  let stopping: Promise<unknown> = Promise.resolve()
  const stop = () => {
    stopping = Promise.resolve(runner.cancel?.()).catch(() => undefined)
  }

  const checkpoint = async () => {
    if (performance.now() - reported >= PROGRESS_INTERVAL_MS) {
      onProgress({ ...progress })
      // Lets the message arrive that stops the import.
      await Bun.sleep(0)
      reported = performance.now()
    }
    if (signal.aborted) throw createDriverError("cancelled", "Import stopped")
  }

  const runStatement = async (text: string) => {
    if (undo) {
      if (/^(BEGIN|START\s+TRANSACTION|COMMIT|END)\b/i.test(text)) return
      if (/^(ROLLBACK|ABORT)\b(?!\s+((WORK|TRANSACTION)\s+)?TO\b)/i.test(text)) {
        throw createDriverError(
          "other",
          "The file has a ROLLBACK of its own, which works only when the import keeps what ran before an error",
        )
      }
      // Some of SQLite's settings have no effect in a transaction.
      if (!began && !(dialect.base === "sqlite" && /^PRAGMA\b/i.test(text))) {
        await runner.run("BEGIN")
        began = true
      }
    }
    await runner.run(text)
  }

  signal.addEventListener("abort", stop)
  try {
    progress.totalBytes = (await stat(sourcePath)).size
    const chunks = readText(sourcePath, (bytes) => (progress.bytesRead += bytes))
    for await (const part of splitSql(chunks, dialect)) {
      await checkpoint()
      try {
        if (part.kind === "command") {
          // pg_dump writes these two around its files. They limit what psql does.
          if (/^\\(un)?restrict\b/.test(part.text)) continue
          throw createDriverError(
            "other",
            `${part.text.split(/\s/, 1)[0]} is a command for PostgreSQL's psql program, which Rowhound cannot run`,
          )
        }
        const setsEncoding = dialect.base === "postgres" && /^SET\s+client_encoding\b/i.test(part.text)
        const encoding = /^SET\s+client_encoding\s*(?:=|TO)\s*'?([\w-]+)/i.exec(part.text)?.[1]
        if (setsEncoding && encoding && !/^(utf-?8|unicode|sql_ascii)$/i.test(encoding)) {
          throw createDriverError("other", `The file uses the encoding ${encoding}, and Rowhound can only import UTF-8`)
        }
        if (part.kind === "copy") {
          if (undo && !began) {
            await runner.run("BEGIN")
            began = true
          }
          await runner.copy!(part.text, reportRows(part.data, checkpoint))
        } else if (!setsEncoding) {
          // The driver sends UTF-8, whatever the file says.
          await runStatement(part.text)
        }
        progress.statements++
      } catch (error) {
        throw atLine(part.line, part.text, toDriverError(error))
      }
    }
    await checkpoint()
    finishing = true
    const warnings: string[] = []
    if (began) await runner.run("COMMIT")
    else if (!undo && (await runner.transaction()) !== "idle") {
      await runner.run("ROLLBACK")
      warnings.push("The file ends inside a transaction, so the changes of that transaction were undone.")
    }
    onProgress({ ...progress })
    return { statements: progress.statements, warnings }
  } catch (cause) {
    await stopping
    const error = signal.aborted
      ? createDriverError("cancelled", "Import stopped")
      : toDriverError(cause)
    const open = began || (await runner.transaction().catch(() => "idle")) !== "idle"
    // Closing the session does the same if this fails.
    if (open) await runner.run("ROLLBACK").catch(() => undefined)
    const count = progress.statements
    const outcome =
      finishing && error.kind === "connection-lost"
        ? "The connection ended while the changes were being saved, so check whether they are there."
        : undo || count === 0
          ? "Nothing was imported."
          : open
            ? "The transaction that the file had open was undone. What ran before that was kept."
            : count === 1
              ? "The statement before it was kept."
              : `The ${count.toLocaleString("en-US")} statements before it were kept.`
    throw createDriverError(error.kind, `${error.message.replace(/\.?$/, ".")} ${outcome}`)
  } finally {
    signal.removeEventListener("abort", stop)
  }
}

async function* reportRows(data: AsyncIterable<string>, checkpoint: () => Promise<void>) {
  for await (const rows of data) {
    await checkpoint()
    yield rows
  }
}
