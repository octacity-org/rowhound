# Vendored ANTLR Grammars

These grammars are vendored from [antlr/grammars-v4](https://github.com/antlr/grammars-v4) at pinned commit `ed7602ed3793c0d64db51c3eec804d0803a0d87a`.

## Included Files

- `postgresql/`
  - `PostgreSQLLexer.g4`, `PostgreSQLParser.g4`, `COPYRIGHT` from `sql/postgresql/`
  - `PostgreSQLLexerBase.ts`, `PostgreSQLParserBase.ts` from `sql/postgresql/Antlr4ng/`
- `sqlite/`
  - `SQLiteLexer.g4`, `SQLiteParser.g4` from `sql/sqlite/`

## Build & Header Transform

TypeScript parsers are generated at build time (`bun run --cwd packages/sql-syntax build`) via `scripts/generate-parsers.ts` using `antlr-ng` (`1.0.10`) into `src/generated/` (gitignored).

We do **not** run upstream's `transformGrammar.py`. Instead, `scripts/generate-parsers.ts` applies the two TypeScript `@header` substitutions on temporary copies of `PostgreSQLLexer.g4` and `PostgreSQLParser.g4` before invoking `antlr-ng`, keeping the vendored `.g4` files cleanly diffable against upstream.

## Local Patches (candidates to upstream to `grammars-v4`)

All patches below were validated against 1,833 valid statements extracted from PostgreSQL `REL_17_STABLE` (`414e557292880497e1579808ca3da532c772e720`, `src/test/regress/sql/{select,with,window,groupingsets,merge,sqljson,insert_conflict,delete}.sql`):

1. **PostgreSQL `IS [NOT] JSON` predicate (`PostgreSQLParser.g4`):**
   - Upstream already defines `json_predicate_type_constraint` and `json_key_uniqueness_constraint`, but omitted them from `a_expr_is_not`.
   - Added `| json_predicate_type_constraint json_key_uniqueness_constraint?` to `a_expr_is_not`, and simplified `json_predicate_type_constraint` to `JSON (VALUE_P | ARRAY | OBJECT_P | SCALAR)?`.
2. **PostgreSQL `MERGE` statement (`PostgreSQLParser.g4`, surfaced by `merge.sql`):**
   - Replaced the rigid upstream `mergestmt` rule with `with_clause_? MERGE INTO relation_expr_opt_alias USING table_ref ON a_expr merge_when_clause+ returning_clause?`.
   - Split `merge_when_clause` into three alternatives matching PostgreSQL 17 `gram.y`:
     - `WHEN MATCHED` → `UPDATE`, `DELETE`, or `DO NOTHING`;
     - `WHEN NOT MATCHED BY SOURCE` → `UPDATE`, `DELETE`, or `DO NOTHING`;
     - `WHEN NOT MATCHED (BY TARGET)?` → `INSERT` or `DO NOTHING`.
   - Added `| mergestmt` to `explainablestmt` and `preparablestmt` (enabling `EXPLAIN MERGE`, `PREPARE ... AS MERGE`, `COPY (MERGE ...)`, and `WITH ... AS (MERGE ...)`).
3. **PostgreSQL CTE `SEARCH` and `CYCLE` clauses + `BREADTH` typo (`PostgreSQLLexer.g4`, `PostgreSQLParser.g4`, surfaced by `with.sql`):**
   - Fixed upstream lexer typo `BREADTH: 'BREATH';` → `BREADTH: 'BREADTH';`.
   - Added optional `cte_search_clause` and `cte_cycle_clause` to `common_table_expr`.
4. **PostgreSQL `GROUP BY [ALL | DISTINCT]` (`PostgreSQLParser.g4`, surfaced by `groupingsets.sql`):**
   - Added optional `(ALL | DISTINCT)?` set quantifier to `group_clause`.
5. **PostgreSQL `FORMAT JSON` (`PostgreSQLParser.g4`, surfaced by `sqljson.sql`):**
   - Fixed `json_format_clause` to use `FORMAT JSON` instead of upstream's leftover Bison lookahead token `FORMAT_LA`.
6. **PostgreSQL `JSON_OBJECTAGG` / `JSON_ARRAYAGG` (`PostgreSQLParser.g4`, surfaced by `sqljson.sql`):**
   - Hooked `| json_aggregate_func filter_clause? over_clause?` into `func_expr` and made `json_returning_clause` optional in `json_aggregate_func`.
7. **PostgreSQL SQL-standard function bodies (`PostgreSQLParser.g4`, surfaced by `window.sql`):**
   - Added `sql_body_clause` (`RETURN a_expr` and `BEGIN_P ATOMIC ((stmt | RETURN a_expr) SEMI)* END_P`) to `createfunc_opt_item`.
