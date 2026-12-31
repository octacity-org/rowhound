import { createDriverError, type Dialect } from "./types.ts"

export type ScriptPart =
  /** `line` is where the text starts, counted from 1. */
  | { kind: "statement"; line: number; text: string }
  /** The rows are in the script too. Read all of them before the next part. */
  | { kind: "copy"; line: number; text: string; data: AsyncIterable<string> }
  /** A line for PostgreSQL's `psql` program, such as `\connect`. */
  | { kind: "command"; line: number; text: string }

/** Everything that matters for where a statement ends. */
const TOKEN = /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*|--|\/\*|['"`[;()$]/g
const DOLLAR_QUOTE = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y
const ROUTINE = /^CREATE (OR REPLACE )?(FUNCTION|PROCEDURE)\b/
const TRIGGER = /^CREATE (TEMP |TEMPORARY )?TRIGGER\b/
const COPY_FROM_STDIN = /^COPY\b.*\bFROM\s+STDIN\b/is
const BACKSLASH_ESCAPES = /^SET\s+standard_conforming_strings\s*(?:=|TO)\s*'?(on|off)\b/i

/** Splits a script that arrives in pieces, and keeps only the current statement in memory. */
export async function* splitSql(
  chunks: AsyncIterable<string>,
  dialect: Dialect,
): AsyncGenerator<ScriptPart> {
  const postgres = dialect.base === "postgres"
  const sqlite = dialect.base === "sqlite"
  const nameQuotes = dialect.identifierQuotes ?? '"'
  const source = chunks[Symbol.asyncIterator]()

  let text = ""
  /** What is before this has been looked at. */
  let at = 0
  /** Where the current statement starts in `text`, or -1 before its first token. */
  let start = -1
  let line = 1
  let lineCountedTo = 0
  let escapesInStrings = false

  const lineAt = (offset: number) => {
    for (let next: number; (next = text.indexOf("\n", lineCountedTo)) !== -1 && next < offset; ) {
      line++
      lineCountedTo = next + 1
    }
    lineCountedTo = Math.max(lineCountedTo, offset)
    return line
  }

  /** Adds the next piece, and drops what is no longer needed. False at the end of the script. */
  const more = async () => {
    const { done, value } = await source.next()
    if (done) return false
    const drop = Math.min(start === -1 ? at : start, text.length)
    lineAt(drop)
    text = text.slice(drop) + value
    at -= drop
    lineCountedTo -= drop
    if (start !== -1) start -= drop
    return true
  }

  const has = async (length: number) => {
    while (text.length < at + length) if (!(await more())) return false
    return true
  }

  const skipPast = async (end: string) => {
    for (;;) {
      const found = text.indexOf(end, at)
      if (found !== -1) {
        at = found + end.length
        return
      }
      at = Math.max(at, text.length - end.length + 1)
      if (!(await more())) {
        at = text.length
        return
      }
    }
  }

  /** Skips the rest of a string in which a backslash escapes the next character. */
  const skipEscapedString = async () => {
    const special = /['\\]/g
    for (;;) {
      special.lastIndex = at
      const found = special.exec(text)
      at = found ? found.index + 1 : text.length
      if (!found) {
        if (!(await more())) return
        continue
      }
      const escaped = found[0] === "\\"
      if (!(await has(1))) return
      if (escaped || text[at] === "'") at++
      else return
    }
  }

  const skipComment = async () => {
    if (sqlite) return skipPast("*/")
    const edge = /\/\*|\*\//g
    for (let depth = 1; depth > 0; ) {
      edge.lastIndex = at
      const found = edge.exec(text)
      if (found) {
        at = edge.lastIndex
        depth += found[0] === "/*" ? 1 : -1
      } else {
        at = Math.max(at, text.length - 1)
        if (!(await more())) {
          at = text.length
          return
        }
      }
    }
  }

  async function* copyData(): AsyncGenerator<string> {
    await skipPast("\n")
    for (;;) {
      // `at` is at the start of a line. A line with only `\.` ends the rows.
      let end = text.indexOf("\\.", at)
      while (end !== -1 && end !== at && text[end - 1] !== "\n") end = text.indexOf("\\.", end + 1)
      const lineEnd = end === -1 ? -1 : text.indexOf("\n", end)
      if (lineEnd !== -1 && /^\\\.\r?$/.test(text.slice(end, lineEnd))) {
        if (end > at) yield text.slice(at, end)
        at = lineEnd + 1
        return
      }
      const complete = lineEnd !== -1 ? lineEnd + 1 : end !== -1 ? end : text.lastIndexOf("\n") + 1
      if (complete > at) {
        const rows = text.slice(at, complete)
        at = complete
        yield rows
      }
      if (lineEnd !== -1) continue
      if (!(await more())) {
        if (/^\\\.\r?$/.test(text.slice(at))) {
          at = text.length
          return
        }
        throw createDriverError("other", "The file ends in the middle of the rows for COPY.")
      }
    }
  }

  for (;;) {
    // Between statements.
    const first = /[^\s;]/g
    first.lastIndex = at
    at = first.exec(text)?.index ?? text.length
    if (at === text.length) {
      if (await more()) continue
      return
    }
    await has(2)
    if (text.startsWith("--", at)) {
      await skipPast("\n")
      continue
    }
    if (text.startsWith("/*", at)) {
      at += 2
      await skipComment()
      continue
    }
    start = at
    if (postgres && text[at] === "\\") {
      await skipPast("\n")
      const command = text.slice(start, at).trimEnd()
      const commandLine = lineAt(start)
      start = -1
      yield { kind: "command", line: commandLine, text: command }
      continue
    }

    let words = ""
    let wordCount = 0
    let parentheses = 0
    /** How many `BEGIN` and `CASE` are open in the body of a PostgreSQL routine. */
    let bodyDepth = 0
    let previous = ""
    let beforePrevious = ""
    let end = -1
    while (end === -1) {
      TOKEN.lastIndex = at
      let found = TOKEN.exec(text)
      while (!found || TOKEN.lastIndex === text.length) {
        // The next piece could go on with this token, or complete a `--` or `/*`.
        const half = !found && /[-/]/.test(text.at(-1)!) ? 1 : 0
        at = found?.index ?? Math.max(at, text.length - half)
        if (!(await more())) break
        TOKEN.lastIndex = at
        found = TOKEN.exec(text)
      }
      if (!found) {
        end = at = text.length
        break
      }
      const token = found[0]
      const tokenAt = found.index
      at = tokenAt + token.length

      if (token === "--") {
        await skipPast("\n")
        continue
      }
      if (token === "/*") {
        await skipComment()
        continue
      }
      let kind = token
      if (token === "'") {
        const prefixed = !sqlite && previous === "E" && /e/i.test(text[tokenAt - 1] ?? "")
        if (prefixed || escapesInStrings) await skipEscapedString()
        // A doubled quote ends one string and starts the next, which comes to the same.
        else await skipPast("'")
      } else if (nameQuotes.includes(token)) {
        await skipPast(token === "[" ? "]" : token)
      } else if (token === "$") {
        if (dialect.dollarQuotedStrings) {
          at = tokenAt
          let quote: string | undefined
          for (;;) {
            DOLLAR_QUOTE.lastIndex = at
            quote = DOLLAR_QUOTE.exec(text)?.[0]
            // The quote may go on in the next piece.
            if (quote || !/^\$[\w\u0080-\uffff]*$/.test(text.slice(at)) || !(await more())) break
          }
          at += quote?.length ?? 1
          if (quote) await skipPast(quote)
        }
      } else if (token === "(") {
        parentheses++
      } else if (token === ")") {
        if (parentheses > 0) parentheses--
      } else if (token === ";") {
        const inside = postgres
          ? parentheses > 0 || bodyDepth > 0
          : sqlite && TRIGGER.test(words) && !(previous === "END" && beforePrevious === ";")
        if (!inside) end = at - 1
      } else if (/\w/.test(token) || token.length > 1) {
        kind = token.toUpperCase()
        if (wordCount++ < 4) words += `${kind} `
        if (postgres && ROUTINE.test(words)) {
          if (kind === "BEGIN" || (kind === "CASE" && bodyDepth > 0)) bodyDepth++
          else if (kind === "END" && bodyDepth > 0) bodyDepth--
        }
      }
      beforePrevious = previous
      previous = kind
    }

    const statement = text.slice(start, end).trimEnd()
    const statementLine = lineAt(start)
    start = -1
    const escapes = postgres && BACKSLASH_ESCAPES.exec(statement)
    if (escapes) escapesInStrings = escapes[1]!.toLowerCase() === "off"
    if (postgres && COPY_FROM_STDIN.test(statement)) {
      yield { kind: "copy", line: statementLine, text: statement, data: copyData() }
    } else {
      yield { kind: "statement", line: statementLine, text: statement }
    }
  }
}
