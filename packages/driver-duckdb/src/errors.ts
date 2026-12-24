import { createDriverError, isDriverError, type DriverError } from "@rowhound/driver-api"

/** What DuckDB gives as an error's message with the setting `errors_as_json`. */
interface DuckDbError {
  exception_type: string
  exception_message: string
  /** Counts bytes of the statement as UTF-8, from 0. */
  position?: string
}

function parseError(message: string): DuckDbError | null {
  const start = message.indexOf("{")
  if (start === -1) return null
  try {
    const parsed = JSON.parse(message.slice(start))
    return typeof parsed.exception_message === "string" ? parsed : null
  } catch {
    return null
  }
}

/** Places the error in `sql`, the text that DuckDB was given. */
export function toDuckDbError(error: unknown, sql = ""): DriverError {
  if (isDriverError(error)) return error
  const message = error instanceof Error ? error.message : String(error)
  const details = parseError(message)
  if (!details) {
    // Errors of opening a file are plain text.
    return createDriverError(/could not set lock on file/i.test(message) ? "busy" : "other", message)
  }
  const { exception_type: type, exception_message: text, position } = details
  if (type.toUpperCase() === "INTERRUPT") {
    return createDriverError("cancelled", "Query cancelled")
  }
  return createDriverError(
    type === "Parser" ? "syntax" : "other",
    `${type} Error: ${text}`,
    position === undefined
      ? undefined
      : [...Buffer.from(sql).subarray(0, Number(position)).toString()].length + 1,
  )
}
