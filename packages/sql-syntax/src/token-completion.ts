import { sameName, unquoteIdentifier } from "./completion.ts"
import type { CompletionScope, ScopeTable, TokenSpan } from "./types.ts"

/** Kinds that a word can have while it is being typed. */
export const WORD_KINDS: ReadonlySet<string> = new Set([
  "identifier",
  "quoted-identifier",
  "keyword",
  "type",
  "boolean",
  "null",
])

const KEYWORDS = [
  "AND", "AS", "ASC", "BETWEEN", "BY", "CASE", "DELETE", "DESC", "DISTINCT", "ELSE", "END",
  "EXISTS", "FROM", "GROUP BY", "HAVING", "IN", "INNER JOIN", "INSERT INTO", "IS", "JOIN",
  "LEFT JOIN", "LIKE", "LIMIT", "NOT", "NULL", "OFFSET", "ON", "OR", "ORDER BY", "SELECT", "SET",
  "THEN", "UNION", "UPDATE", "USING", "VALUES", "WHEN", "WHERE", "WITH",
]

const TABLE_KEYWORDS = new Set(["FROM", "JOIN", "INTO", "UPDATE", "TABLE"])

/** What fits after `tokens`, judged by the last keyword. Used where no parser can tell. */
export function keywordFit(text: string, tokens: TokenSpan[]) {
  const last = tokens.at(-1)
  const keyword = tokens.findLast((token) => token.kind === "keyword")
  const word = keyword ? text.slice(keyword.from, keyword.to).toUpperCase() : ""
  const afterComma = last !== undefined && text.slice(last.from, last.to) === ","
  const tables = TABLE_KEYWORDS.has(word) && (last === keyword || afterComma)
  return {
    keywords: KEYWORDS,
    tables,
    columns: !tables && keyword !== undefined,
    functions: !tables && keyword !== undefined,
  }
}

/** The tables named after FROM, JOIN, INTO and UPDATE anywhere in the statement, and its CTEs. */
export function scopeFromTokens(text: string, tokens: TokenSpan[]): CompletionScope {
  const at = (i: number) => (tokens[i] ? text.slice(tokens[i].from, tokens[i].to) : "")
  const upper = (i: number) => at(i).toUpperCase()
  const isName = (i: number) =>
    tokens[i]?.kind === "identifier" || tokens[i]?.kind === "quoted-identifier"

  const scope: ScopeTable[] = []
  const ctes: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    if (isName(i) && upper(i + 1) === "AS" && at(i + 2) === "(" && /^(WITH|RECURSIVE|,)$/.test(upper(i - 1))) {
      ctes.push(unquoteIdentifier(at(i)))
    }
    if (tokens[i]!.kind !== "keyword" || !TABLE_KEYWORDS.has(upper(i))) continue
    let next = i
    do {
      next++
      if (!isName(next)) break
      const path = [unquoteIdentifier(at(next++))]
      while (at(next) === "." && isName(next + 1)) {
        path.push(unquoteIdentifier(at(next + 1)))
        next += 2
      }
      const name = path.at(-1)!
      const schema = path.at(-2)
      if (upper(next) === "AS") next++
      const alias = isName(next) ? unquoteIdentifier(at(next++)) : name
      scope.push({
        name: alias,
        columns: [],
        tables: ctes.some((cte) => !schema && sameName(cte, name))
          ? []
          : [schema ? { schema, name } : { name }],
      })
    } while (at(next) === ",")
  }
  return { scope, ctes }
}
