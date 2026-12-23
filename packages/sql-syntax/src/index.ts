export { createSqlDocument } from "./lezer.ts"
export { parsePostgreSQL, parseSQLite, parseSqlWithAntlr } from "./antlr.ts"
export type { AntlrDialect, AntlrParseResult, ParseStage } from "./antlr.ts"
export type {
  CompletionContext,
  CompletionScope,
  ScopeTable,
  SqlDialect,
  SqlDocument,
  StatementKind,
  StatementRange,
  SyntaxErrorSpan,
  TableName,
  TokenKind,
  TokenSpan,
  TokenizeOptions,
} from "./types.ts"
