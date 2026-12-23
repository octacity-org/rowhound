import type { SqlDocument, SyntaxErrorSpan } from "@rowhound/sql-syntax"
import { statementAtCaret } from "./statements"

/** The first syntax error of the statement at the caret, with offsets in the script. */
export function findSyntaxError(document: SqlDocument, offset: number): SyntaxErrorSpan | null {
  const statement = statementAtCaret(document, offset)
  return (statement && document.errors(statement.from)[0]) ?? null
}
