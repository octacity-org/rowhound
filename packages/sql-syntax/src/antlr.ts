import {
  ATNConfigSet,
  BailErrorStrategy,
  BaseErrorListener,
  CharStream,
  CommonTokenStream,
  DFA,
  DefaultErrorStrategy,
  Parser,
  PredictionMode,
  RecognitionException,
  Recognizer,
  Token,
} from "antlr4ng"
import { PostgreSQLLexer } from "./generated/postgresql/PostgreSQLLexer.js"
import { PostgreSQLParser } from "./generated/postgresql/PostgreSQLParser.js"
import { SQLiteLexer } from "./generated/sqlite/SQLiteLexer.js"
import { SQLiteParser } from "./generated/sqlite/SQLiteParser.js"
import type { SyntaxErrorSpan } from "./types.ts"

export type AntlrDialect = "postgres" | "sqlite"
export type ParseStage = "SLL" | "LL"

export interface AntlrParseResult {
  dialect: AntlrDialect
  stage: ParseStage
  errors: SyntaxErrorSpan[]
}

function lineColToOffset(text: string, line: number, column: number): number {
  let currentLine = 1
  let offset = 0
  while (currentLine < line && offset < text.length) {
    const ch = text.charCodeAt(offset)
    offset += 1
    if (ch === 10 /* \n */) {
      currentLine += 1
    }
  }
  return Math.min(text.length, offset + column)
}

export class CollectingErrorListener extends BaseErrorListener {
  readonly errors: SyntaxErrorSpan[] = []

  constructor(private readonly source: string) {
    super()
  }

  override syntaxError<S extends Token | number>(
    _recognizer: Recognizer<any>,
    offendingSymbol: S | null,
    line: number,
    charPositionInLine: number,
    msg: string,
    _e: RecognitionException | null,
  ): void {
    let from: number
    let to: number

    if (offendingSymbol && typeof offendingSymbol === "object" && "start" in offendingSymbol) {
      const token = offendingSymbol as Token
      const start = token.start
      const stop = token.stop
      if (start >= 0 && stop >= start) {
        from = Math.min(this.source.length, start)
        to = Math.min(this.source.length, stop + 1)
      } else {
        from = lineColToOffset(this.source, line, charPositionInLine)
        to = from
      }
    } else {
      from = lineColToOffset(this.source, line, charPositionInLine)
      to = Math.min(this.source.length, from + 1)
    }

    this.errors.push({ from, to, message: msg })
  }

  override reportAmbiguity(
    _recognizer: Parser,
    _dfa: DFA,
    _startIndex: number,
    _stopIndex: number,
    _exact: boolean,
    _ambigAlts: any,
    _configs: ATNConfigSet,
  ): void {
    // Expected in community SQL grammars; not a syntax error.
  }
}

function parseTwoStage(
  dialect: AntlrDialect,
  sql: string,
  createLexerAndParser: (stream: CharStream) => {
    lexer: { removeErrorListeners(): void; addErrorListener(l: BaseErrorListener): void }
    tokens: CommonTokenStream
    parser: Parser
    runStartRule(): void
  },
): AntlrParseResult {
  const input = CharStream.fromString(sql)
  const { lexer, tokens, parser, runStartRule } = createLexerAndParser(input)

  const lexerErrors = new CollectingErrorListener(sql)
  lexer.removeErrorListeners()
  lexer.addErrorListener(lexerErrors)

  // Stage 1: fast SLL prediction mode with BailErrorStrategy.
  parser.removeErrorListeners()
  parser.interpreter.predictionMode = PredictionMode.SLL
  parser.errorHandler = new BailErrorStrategy()

  try {
    runStartRule()
    if (lexerErrors.errors.length === 0) {
      return { dialect, stage: "SLL", errors: [] }
    }
  } catch {
    // SLL failed; fall back to full LL below.
  }

  // Stage 2: full LL prediction mode with DefaultErrorStrategy and error collection.
  tokens.seek(0)
  parser.reset()
  parser.interpreter.predictionMode = PredictionMode.LL
  parser.errorHandler = new DefaultErrorStrategy()

  const parserErrors = new CollectingErrorListener(sql)
  parser.removeErrorListeners()
  parser.addErrorListener(parserErrors)

  runStartRule()

  return {
    dialect,
    stage: "LL",
    errors: [...lexerErrors.errors, ...parserErrors.errors],
  }
}

export function parsePostgreSQL(sql: string): AntlrParseResult {
  return parseTwoStage("postgres", sql, (stream) => {
    const lexer = new PostgreSQLLexer(stream)
    const tokens = new CommonTokenStream(lexer)
    const parser = new PostgreSQLParser(tokens)
    return {
      lexer,
      tokens,
      parser,
      runStartRule: () => {
        parser.root()
      },
    }
  })
}

export function parseSQLite(sql: string): AntlrParseResult {
  return parseTwoStage("sqlite", sql, (stream) => {
    const lexer = new SQLiteLexer(stream)
    const tokens = new CommonTokenStream(lexer)
    const parser = new SQLiteParser(tokens)
    return {
      lexer,
      tokens,
      parser,
      runStartRule: () => {
        parser.parse()
      },
    }
  })
}

export function parseSqlWithAntlr(dialect: AntlrDialect, sql: string): AntlrParseResult {
  return dialect === "postgres" ? parsePostgreSQL(sql) : parseSQLite(sql)
}
