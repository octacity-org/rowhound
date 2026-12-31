import type { ObjectConstraint } from "./types.ts"

const TOKEN = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|\w+|\S/g

/** SQLite has no list of its check constraints, so this finds them in a table's `CREATE TABLE`. */
export function sqliteChecks(table: string, createSql: string, columns: readonly string[]): ObjectConstraint[] {
  const tokens = [...createSql.matchAll(TOKEN)].filter(([text]) => !/^(--|\/\*)/.test(text))
  const checks: ObjectConstraint[] = []
  for (let at = 0; at < tokens.length - 1; at++) {
    if (!/^check$/i.test(tokens[at]![0]) || tokens[at + 1]![0] !== "(") continue
    const start = at + 1
    const words = new Set<string>()
    let depth = 0
    for (at = start; at < tokens.length; at++) {
      const text = tokens[at]![0]
      if (text === "(") depth++
      else if (text === ")" && --depth === 0) break
      else if (/^["`[]/.test(text)) words.add(text.slice(1, -1).toLowerCase())
      else words.add(text.toLowerCase())
    }
    const end = tokens[Math.min(at, tokens.length - 1)]!.index + 1
    checks.push({
      name: `check_${table}_${checks.length}`,
      kind: "check",
      columns: columns.filter((column) => words.has(column.toLowerCase())),
      definition: `CHECK ${createSql.slice(tokens[start]!.index, end)}`,
    })
  }
  return checks
}
