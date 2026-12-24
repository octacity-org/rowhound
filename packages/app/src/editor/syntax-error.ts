import type { DriverError } from "@rowhound/driver-api"
import type { SqlDocument, SyntaxErrorSpan } from "@rowhound/sql-syntax"
import type { OpenConnection } from "../connections/open-connection"
import { errorOffset, statementAtCaret } from "./statements"

/** The first syntax error of the statement at the caret, with offsets in the script. */
export function findSyntaxError(document: SqlDocument, offset: number): SyntaxErrorSpan | null {
  const statement = statementAtCaret(document, offset)
  return (statement && document.errors(statement.from)[0]) ?? null
}

/** Whether the database's own parser checks the syntax, because `findSyntaxError` cannot. */
export function driverChecksSyntax(connection: OpenConnection): boolean {
  return connection.saved.driverId === "duckdb"
}

/** Like `findSyntaxError`, with the database's own parser. */
export async function findDriverSyntaxError(
  connection: OpenConnection,
  document: SqlDocument,
  offset: number,
): Promise<SyntaxErrorSpan | null> {
  const statement = statementAtCaret(document, offset)
  if (!statement) return null
  const { text } = document
  // This session is never busy with a query of the user.
  const session = await connection.driverConnection.metadata()
  const error = (await session.extra("syntaxError", statement.text)) as DriverError | null
  if (error?.position === undefined) return null
  const from = Math.min(errorOffset(statement, error.position), statement.to - 1)
  const [word] = /^[\p{L}\p{N}_$]+/u.exec(text.slice(from, statement.to)) ?? [" "]
  return { from, to: from + word.length, message: error.message }
}
