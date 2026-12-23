export interface SqlDialect {
  base: "standard" | "postgres" | "sqlite" | "mysql"
  keywords?: string[]
  reservedKeywords?: string[]
  types?: string[]
  identifierQuotes?: string
  dollarQuotedStrings?: boolean
  quoteIdentifier?(name: string): string
}

export type TokenKind =
  | "keyword"
  | "type"
  | "identifier"
  | "quoted-identifier"
  | "string"
  | "number"
  | "boolean"
  | "null"
  | "comment"
  | "operator"
  | "punctuation"
  | "other"

export interface TokenSpan {
  from: number
  to: number
  kind: TokenKind
}

export type StatementKind = "read" | "write" | "unknown"

export interface StatementRange {
  from: number
  to: number
  text: string
  kind: StatementKind
}

export interface TableName {
  schema?: string
  name: string
}

/** A table, CTE or subquery that the caret can take columns from. */
export interface ScopeTable {
  /** What the statement calls it: the alias, or else the table's own name. */
  name: string
  /** Columns that the statement itself names, as a CTE or subquery does. */
  columns: string[]
  /** Database tables whose columns it also has. */
  tables: TableName[]
}

export interface CompletionScope {
  /** Nearest first. */
  scope: ScopeTable[]
  /** Names of the common table expressions that a FROM can use here. */
  ctes: string[]
}

export interface CompletionContext extends CompletionScope {
  /** The part of the text that an accepted completion replaces. */
  from: number
  to: number
  /** The name typed so far. */
  prefix: string
  /** The name before a dot: a table, an alias or a schema. */
  qualifier: string | null
  /** Keywords that fit here, in upper case. */
  keywords: string[]
  /** Whether a table, a column or a function name fits here. */
  tables: boolean
  columns: boolean
  functions: boolean
}

export interface SyntaxErrorSpan {
  from: number
  to: number
  message: string
}

export interface TokenizeOptions {
  knownIdentifiers?: ReadonlySet<string>
}

export interface SqlDocument {
  readonly dialect: SqlDialect
  readonly text: string
  applyEdit(from: number, to: number, insert: string): void
  setText(text: string): void
  tokens(options?: TokenizeOptions): TokenSpan[]
  statements(): StatementRange[]
  statementAt(offset: number): StatementRange | null
  /** What fits at `offset`, or null inside a string, a comment or a number. */
  completionContext(offset: number): CompletionContext | null
  /** The syntax errors of the statement at `offset`. Empty for a dialect without a parser. */
  errors(offset: number): SyntaxErrorSpan[]
}
