import { CodeCompletionCore } from "antlr4-c3"
import {
  CharStream,
  CommonToken,
  CommonTokenStream,
  DefaultErrorStrategy,
  type Lexer,
  ListTokenSource,
  type Parser,
  ParserRuleContext,
  type ParseTree,
  PredictionMode,
  TerminalNode,
  Token,
} from "antlr4ng"
import { type AntlrDialect, CollectingErrorListener } from "./antlr.ts"
import { PostgreSQLLexer } from "./generated/postgresql/PostgreSQLLexer.js"
import { PostgreSQLParser as Pg } from "./generated/postgresql/PostgreSQLParser.js"
import { SQLiteLexer } from "./generated/sqlite/SQLiteLexer.js"
import { SQLiteParser as Lite } from "./generated/sqlite/SQLiteParser.js"
import type { CompletionScope, ScopeTable, TableName } from "./types.ts"

/** Stands in for the name being typed, so that a half-typed statement still parses. */
const PLACEHOLDER = "rowhound_caret"

/** What the grammar allows at the caret, and the tables the caret can see. */
export interface ParsedCompletion extends CompletionScope {
  keywords: string[]
  tables: boolean
  columns: boolean
  functions: boolean
  /** The statement did not parse completely, so `scope` may miss tables. */
  incomplete: boolean
}

type Meaning = "table" | "column" | "function" | "name"

/** The rules of a grammar that completion looks at. */
interface Grammar {
  createLexer(input: CharStream): Lexer
  createParser(tokens: CommonTokenStream): Parser
  parse(parser: Parser): ParserRuleContext
  identifier: number
  /** Rules that a single identifier satisfies. */
  replaceable: Set<number>
  /** What a name means in each rule that takes one. "name" is a new or unknown name. */
  meanings: Map<number, Meaning>
  /** Refines a meaning by the rules around it, outermost first. */
  refine(rule: number, meaning: Meaning, within: number[]): Meaning
  /** Statements and SELECT cores, whose tables their own expressions can use. */
  scopes: Set<number>
  /** Scopes that name their table as a direct child. */
  ownTable: Set<number>
  /** Complete queries. Tables inside one are not visible outside it. */
  queries: Set<number>
  selectCore: number
  from: Set<number>
  insert: number
  /** One table, function or subquery in a FROM clause, or the target of a statement. */
  sources: Set<number>
  sourceNames: Set<number>
  schemaName: number
  aliases: Set<number>
  cte: number
  cteNames: Set<number>
  resultColumn: number
  resultAliases: Set<number>
}

/** Rules in which a `qualified_name` is the name of the new object. */
const PG_CREATED = new Set([
  Pg.RULE_createstmt,
  Pg.RULE_create_as_target,
  Pg.RULE_create_mv_target,
  Pg.RULE_createforeigntablestmt,
  Pg.RULE_createseqstmt,
  Pg.RULE_viewstmt,
])

const POSTGRES: Grammar = {
  createLexer: (input) => new PostgreSQLLexer(input),
  createParser: (tokens) => new Pg(tokens),
  parse: (parser) => (parser as Pg).root(),
  identifier: PostgreSQLLexer.Identifier,
  replaceable: new Set([
    ...Pg.ruleNames.flatMap((name, rule) => (/^[ac]_expr/.test(name) ? [rule] : [])),
    Pg.RULE_expr_list,
    Pg.RULE_target_list,
  ]),
  meanings: new Map<number, Meaning>([
    [Pg.RULE_columnref, "column"],
    [Pg.RULE_insert_column_item, "column"],
    [Pg.RULE_set_target, "column"],
    [Pg.RULE_columnElem, "column"],
    [Pg.RULE_relation_expr, "table"],
    [Pg.RULE_qualified_name, "table"],
    [Pg.RULE_func_name, "function"],
    [Pg.RULE_any_name, "name"],
    [Pg.RULE_name_list, "name"],
    [Pg.RULE_name, "name"],
    [Pg.RULE_colid, "name"],
    [Pg.RULE_colLabel, "name"],
    [Pg.RULE_bareColLabel, "name"],
    [Pg.RULE_type_function_name, "name"],
  ]),
  refine(rule, meaning, within) {
    if (rule === Pg.RULE_qualified_name) {
      return PG_CREATED.has(within.at(-1)!) ? "name" : meaning
    }
    if (rule === Pg.RULE_any_name && within.includes(Pg.RULE_dropstmt)) return "table"
    if (rule === Pg.RULE_name_list && within.includes(Pg.RULE_join_qual)) return "column"
    if (
      rule === Pg.RULE_colid &&
      (within.at(-1) === Pg.RULE_index_elem || within.at(-1) === Pg.RULE_alter_table_cmd)
    ) {
      return "column"
    }
    return meaning
  },
  scopes: new Set([
    Pg.RULE_simple_select_pramary,
    Pg.RULE_updatestmt,
    Pg.RULE_deletestmt,
    Pg.RULE_insertstmt,
    Pg.RULE_mergestmt,
    Pg.RULE_indexstmt,
    Pg.RULE_altertablestmt,
  ]),
  ownTable: new Set(),
  queries: new Set([Pg.RULE_select_no_parens, Pg.RULE_select_with_parens]),
  selectCore: Pg.RULE_simple_select_pramary,
  from: new Set([Pg.RULE_from_clause, Pg.RULE_using_clause]),
  insert: Pg.RULE_insertstmt,
  sources: new Set([
    Pg.RULE_table_ref,
    Pg.RULE_relation_expr_opt_alias,
    Pg.RULE_insert_target,
    Pg.RULE_relation_expr,
  ]),
  sourceNames: new Set([Pg.RULE_relation_expr, Pg.RULE_qualified_name]),
  schemaName: -1,
  aliases: new Set([Pg.RULE_alias_clause, Pg.RULE_func_alias_clause, Pg.RULE_colid]),
  cte: Pg.RULE_common_table_expr,
  cteNames: new Set([Pg.RULE_name, Pg.RULE_name_list_]),
  resultColumn: Pg.RULE_target_el,
  resultAliases: new Set([Pg.RULE_colLabel, Pg.RULE_bareColLabel]),
}

const SQLITE: Grammar = {
  createLexer: (input) => new SQLiteLexer(input),
  createParser: (tokens) => new Lite(tokens),
  parse: (parser) => (parser as Lite).parse(),
  identifier: SQLiteLexer.IDENTIFIER,
  replaceable: new Set(
    Lite.ruleNames.flatMap((name, rule) => (/^expr(_|$)/.test(name) ? [rule] : [])),
  ),
  meanings: new Map<number, Meaning>([
    [Lite.RULE_column_name, "column"],
    [Lite.RULE_column_name_excluding_string, "column"],
    [Lite.RULE_table_name, "table"],
    [Lite.RULE_foreign_table, "table"],
    [Lite.RULE_function_name, "function"],
    [Lite.RULE_schema_name, "name"],
    [Lite.RULE_any_name, "name"],
    [Lite.RULE_any_name_excluding_joins, "name"],
    [Lite.RULE_any_name_excluding_raise, "name"],
    [Lite.RULE_any_name_excluding_string, "name"],
  ]),
  refine(rule, meaning, within) {
    const parent = within.at(-1)
    if (rule === Lite.RULE_table_name) {
      // In an expression this is the qualifier of a column, or a new table's name.
      return parent === Lite.RULE_expr_base ||
        parent === Lite.RULE_result_column ||
        parent === Lite.RULE_create_table_stmt ||
        parent === Lite.RULE_cte_table_name
        ? "name"
        : meaning
    }
    if (rule === Lite.RULE_column_name) {
      return parent === Lite.RULE_column_def ||
        parent === Lite.RULE_cte_table_name ||
        parent === Lite.RULE_create_view_stmt
        ? "name"
        : meaning
    }
    if (rule === Lite.RULE_any_name && parent === Lite.RULE_drop_stmt) return "table"
    return meaning
  },
  scopes: new Set([
    Lite.RULE_select_core,
    Lite.RULE_update_stmt,
    Lite.RULE_delete_stmt,
    Lite.RULE_insert_stmt,
    Lite.RULE_create_index_stmt,
    Lite.RULE_alter_table_stmt,
  ]),
  ownTable: new Set([
    Lite.RULE_insert_stmt,
    Lite.RULE_create_index_stmt,
    Lite.RULE_alter_table_stmt,
  ]),
  queries: new Set([Lite.RULE_select_stmt]),
  selectCore: Lite.RULE_select_core,
  from: new Set([Lite.RULE_join_clause]),
  insert: Lite.RULE_insert_stmt,
  sources: new Set([Lite.RULE_table_or_subquery, Lite.RULE_qualified_table_name]),
  sourceNames: new Set([Lite.RULE_table_name]),
  schemaName: Lite.RULE_schema_name,
  aliases: new Set([
    Lite.RULE_table_alias,
    Lite.RULE_table_alias_excluding_joins,
    Lite.RULE_alias,
  ]),
  cte: Lite.RULE_common_table_expression,
  cteNames: new Set([Lite.RULE_cte_table_name]),
  resultColumn: Lite.RULE_result_column,
  resultAliases: new Set([Lite.RULE_column_alias]),
}

function contexts(node: ParserRuleContext): ParserRuleContext[] {
  return (node.children ?? []).filter(
    (child): child is ParserRuleContext => child instanceof ParserRuleContext,
  )
}

/** The outermost descendants with one of the `wanted` rules, without entering `closed` rules. */
function descendants(
  node: ParserRuleContext,
  wanted: Set<number>,
  closed: Set<number>,
): ParserRuleContext[] {
  return contexts(node).flatMap((child) =>
    wanted.has(child.ruleIndex)
      ? [child]
      : closed.has(child.ruleIndex)
        ? []
        : descendants(child, wanted, closed),
  )
}

function leaves(node: ParseTree): string[] {
  if (node instanceof TerminalNode) return [node.getText()]
  if (node instanceof ParserRuleContext) return (node.children ?? []).flatMap(leaves)
  return []
}

/** A name as the database knows it, without quotes. */
export function unquoteIdentifier(name: string): string {
  const quote = name[0]
  if (quote === '"' || quote === "`") return name.slice(1, -1).replaceAll(quote + quote, quote)
  return quote === "[" ? name.slice(1, -1) : name
}

const NOT_NAMES = new Set(["AS", "ONLY", ".", "*", ",", "(", ")"])

/** The names in a node that holds only names, separators, AS and ONLY. */
function names(node: ParserRuleContext | undefined): string[] {
  return node
    ? leaves(node)
        .filter((text) => !NOT_NAMES.has(text.toUpperCase()))
        .map(unquoteIdentifier)
    : []
}

export function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

class ScopeReader {
  constructor(private readonly grammar: Grammar) {}

  /** The tables and CTEs that an expression at `node` can use, nearest first. */
  read(node: ParserRuleContext): CompletionScope {
    const { grammar } = this
    const path: ParserRuleContext[] = []
    for (let at: ParserRuleContext | null = node; at; at = at.parent) path.push(at)

    const ctes: ScopeTable[] = []
    for (const ancestor of [...path].reverse()) this.addCtes(ancestor, ctes)

    const scope: ScopeTable[] = []
    /** Whether the last step out of a query went through a FROM clause, whose tables it can't see. */
    let hidden = false
    let query = false
    let inCore = false
    for (const ancestor of path) {
      const rule = ancestor.ruleIndex
      if (query && grammar.from.has(rule) && !/\bLATERAL\b/i.test(this.lateral(ancestor, path))) {
        hidden = true
      }
      if (grammar.scopes.has(rule)) {
        if (!hidden && !(query && rule === grammar.insert)) {
          scope.push(...this.tablesOf(ancestor, ctes))
        }
        hidden = false
        query = false
        inCore = rule === grammar.selectCore
      } else if (grammar.queries.has(rule)) {
        // An ORDER BY belongs to the query, outside its SELECT.
        const core = inCore ? undefined : this.firstCore(ancestor)
        if (core && !query) scope.push(...this.tablesOf(core, ctes))
        query = true
        inCore = true
      }
    }
    return { scope, ctes: ctes.map(({ name }) => name) }
  }

  /** The FROM item on the caret's path, up to the caret's own query. */
  private lateral(from: ParserRuleContext, path: ParserRuleContext[]): string {
    const item = path[path.indexOf(from) - 1]
    const nested = path.find((node) => this.grammar.sources.has(node.ruleIndex) && node.parent === item)
    return leaves(nested ?? item ?? from)[0] ?? ""
  }

  private firstCore(query: ParserRuleContext): ParserRuleContext | undefined {
    return descendants(query, new Set([this.grammar.selectCore]), new Set([this.grammar.cte]))[0]
  }

  private addCtes(node: ParserRuleContext, ctes: ScopeTable[]): void {
    const { grammar } = this
    if (!grammar.scopes.has(node.ruleIndex) && !grammar.queries.has(node.ruleIndex)) return
    const closed = new Set([...grammar.queries, ...grammar.scopes])
    for (const cte of descendants(node, new Set([grammar.cte]), closed)) {
      const [name, ...columns] = contexts(cte)
        .filter((child) => grammar.cteNames.has(child.ruleIndex))
        .flatMap(names)
      if (!name) continue
      const body = descendants(cte, grammar.queries, new Set())[0]
      const output = body && columns.length === 0 ? this.outputOf(body, ctes) : undefined
      ctes.push({ name, columns, tables: [], ...output })
    }
  }

  private tablesOf(scope: ParserRuleContext, ctes: ScopeTable[]): ScopeTable[] {
    const { grammar } = this
    const own = grammar.ownTable.has(scope.ruleIndex) ? this.source(scope, ctes, false) : []
    const closed = new Set([...grammar.queries, grammar.cte])
    return [
      ...own,
      ...descendants(scope, grammar.sources, closed).flatMap((item) => this.source(item, ctes)),
    ]
  }

  private source(item: ParserRuleContext, ctes: ScopeTable[], mayBeQuery = true): ScopeTable[] {
    const { grammar } = this
    const children = contexts(item)
    const joined = [
      ...children.filter(
        (child) => child.ruleIndex === item.ruleIndex || grammar.from.has(child.ruleIndex),
      ),
    ].flatMap((child) =>
      grammar.sources.has(child.ruleIndex)
        ? this.source(child, ctes)
        : descendants(child, grammar.sources, grammar.queries).flatMap((c) => this.source(c, ctes)),
    )

    const named = grammar.sourceNames.has(item.ruleIndex)
      ? item
      : children.find((child) => grammar.sourceNames.has(child.ruleIndex))
    const schemaNode = children.find((child) => child.ruleIndex === grammar.schemaName)
    const path = [...names(schemaNode), ...names(named)]
    const name = path.at(-1)
    const schema = path.at(-2)
    const [alias, ...renamed] = names(children.find((child) => grammar.aliases.has(child.ruleIndex)))
    const query = mayBeQuery && children.find((child) => grammar.queries.has(child.ruleIndex))

    const visible = alias ?? name
    if (!visible) return joined
    const cte = name && !schema ? ctes.find((each) => sameName(each.name, name)) : undefined
    const content = query
      ? this.outputOf(query, ctes)
      : cte
        ? { columns: cte.columns, tables: cte.tables }
        : { columns: [], tables: name ? [schema ? { schema, name } : { name }] : [] }
    return [
      renamed.length > 0
        ? { name: visible, columns: renamed, tables: [] }
        : { name: visible, ...content },
      ...joined,
    ]
  }

  /** The columns that a query returns. */
  private outputOf(
    query: ParserRuleContext,
    ctes: ScopeTable[],
  ): { columns: string[]; tables: TableName[] } {
    const { grammar } = this
    const inner = [...ctes]
    this.addCtes(query, inner)
    const core = this.firstCore(query)
    const columns: string[] = []
    const tables: TableName[] = []
    if (!core) return { columns, tables }
    const sources = this.tablesOf(core, inner)
    const closed = new Set([...grammar.queries, ...grammar.from])
    for (const column of descendants(core, new Set([grammar.resultColumn]), closed)) {
      const text = leaves(column)
      const alias = contexts(column).find((child) => grammar.resultAliases.has(child.ruleIndex))
      if (alias) {
        columns.push(...names(alias))
      } else if (text.at(-1) === "*" && (text.length === 1 || text.at(-2) === ".")) {
        const of = text.length === 1 ? undefined : unquoteIdentifier(text.at(-3) ?? "")
        for (const source of sources) {
          if (of !== undefined && !sameName(source.name, of)) continue
          columns.push(...source.columns)
          tables.push(...source.tables)
        }
      } else if (text.every((part, i) => (i % 2 === 1 ? part === "." : /^["`[\p{L}_]/u.test(part)))) {
        columns.push(unquoteIdentifier(text.at(-1)!))
      }
    }
    return { columns, tables }
  }
}

function streamOf(tokens: Token[]): CommonTokenStream {
  const stream = new CommonTokenStream(new ListTokenSource(tokens))
  stream.fill()
  return stream
}

/**
 * The tokens up to the caret, with each finished expression replaced by one identifier.
 * antlr4-c3 walks all of them, and a shorter list with the same structure gives the same answer.
 */
function condense(root: ParserRuleContext, caret: number, grammar: Grammar): Token[] {
  const tokens: Token[] = []
  const visit = (node: ParseTree) => {
    if (node instanceof TerminalNode) {
      const token = node.symbol
      if (token.tokenIndex >= 0 && token.tokenIndex <= caret) tokens.push(token)
      return
    }
    if (!(node instanceof ParserRuleContext)) return
    const { start, stop } = node
    if (!start || start.tokenIndex > caret) return
    // The token before the caret stays, because what follows may continue its expression.
    const finished = stop && stop.tokenIndex >= start.tokenIndex && stop.tokenIndex < caret - 1
    if (finished && grammar.replaceable.has(node.ruleIndex)) {
      const token = CommonToken.fromToken(start)
      token.type = grammar.identifier
      tokens.push(token)
      return
    }
    for (const child of node.children) visit(child)
  }
  visit(root)
  return tokens
}

function keywordOf(parser: Parser, type: number): string | undefined {
  const text = parser.vocabulary.getLiteralName(type)?.slice(1, -1)
  return text && /^[A-Z][A-Z_]*$/i.test(text) ? text.toUpperCase() : undefined
}

/**
 * What fits in `statement` in place of `from`–`to`, the name being typed (empty when none is).
 * After a dot only the scope matters, so a `qualified` name skips the grammar's candidates.
 * Null when the statement has a syntax error before that, where the parser loses its place.
 */
export function completeWithParser(
  dialect: AntlrDialect,
  statement: string,
  from: number,
  to: number,
  qualified: boolean,
): ParsedCompletion | null {
  const grammar = dialect === "postgres" ? POSTGRES : SQLITE
  const sql = `${statement.slice(0, from)}${PLACEHOLDER}${statement.slice(to)}`
  const lexer = grammar.createLexer(CharStream.fromString(sql))
  lexer.removeErrorListeners()
  const tokens = lexer.getAllTokens().filter((token) => token.channel === Token.DEFAULT_CHANNEL)
  const caret = tokens.findIndex((token) => token.start === from)
  if (caret < 0 || tokens[caret]!.text !== PLACEHOLDER) return null

  const parser = grammar.createParser(streamOf(tokens))
  const errors = new CollectingErrorListener(sql)
  parser.removeErrorListeners()
  parser.addErrorListener(errors)
  parser.interpreter.predictionMode = PredictionMode.SLL
  parser.errorHandler = new DefaultErrorStrategy()
  const root = grammar.parse(parser)
  if (errors.errors.some((error) => error.from < from)) return null

  // Before the candidates: their shorter token list renumbers the tokens.
  const caretNode = nodeAt(root, caret)
  const scope = caretNode ? new ScopeReader(grammar).read(caretNode) : { scope: [], ctes: [] }

  const found = new Set<Meaning>()
  const keywords = new Set<string>()
  if (!qualified) {
    const condensed = condense(root, caret, grammar)
    const before = condensed.at(-1) === tokens[caret] ? condensed : tokens.slice(0, caret + 1)
    const candidateParser = grammar.createParser(streamOf(before))
    const core = new CodeCompletionCore(candidateParser)
    core.preferredRules = new Set(grammar.meanings.keys())
    const candidates = core.collectCandidates(before.length - 1)
    for (const [rule, { startTokenIndex, ruleList }] of candidates.rules) {
      if (startTokenIndex !== before.length - 1) continue // The caret continues this name.
      found.add(grammar.refine(rule, grammar.meanings.get(rule)!, ruleList))
    }
    for (const [type, following] of candidates.tokens) {
      const words = [type, ...following].map((each) => keywordOf(parser, each))
      const end = words.indexOf(undefined)
      if (end !== 0) keywords.add(words.slice(0, end < 0 ? undefined : end).join(" "))
    }
  }

  return {
    keywords: [...keywords].sort(),
    tables: found.has("table"),
    columns: found.has("column"),
    functions: found.has("function"),
    incomplete: errors.errors.length > 0,
    ...scope,
  }
}

function nodeAt(node: ParserRuleContext, index: number): ParserRuleContext | null {
  for (const child of node.children ?? []) {
    if (child instanceof TerminalNode) {
      if (child.symbol.tokenIndex === index) return node
    } else if (child instanceof ParserRuleContext) {
      const found = nodeAt(child, index)
      if (found) return found
    }
  }
  return null
}
