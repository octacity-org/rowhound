import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const PKG_DIR = resolve(SCRIPT_DIR, "..")
const GRAMMARS_DIR = join(PKG_DIR, "grammars")
const OUT_DIR = join(PKG_DIR, "src", "generated")

const LEXER_HEADER_PLACEHOLDER = "// Insert here @header for C++ lexer."
const PARSER_HEADER_PLACEHOLDER = "// Insert here @header for C++ parser."

const LEXER_TS_HEADER = '@header {import { PostgreSQLLexerBase } from "./PostgreSQLLexerBase.js"}'
const PARSER_TS_HEADER = '@header {import { PostgreSQLParserBase } from "./PostgreSQLParserBase.js"}'

function applyPostgresHeaderEdits(source: string, filename: string): string {
  let updated = source
  if (filename === "PostgreSQLLexer.g4") {
    if (!updated.includes(LEXER_HEADER_PLACEHOLDER)) {
      throw new Error(`Expected placeholder "${LEXER_HEADER_PLACEHOLDER}" in ${filename}`)
    }
    updated = updated.replace(LEXER_HEADER_PLACEHOLDER, LEXER_TS_HEADER)
  }
  if (filename === "PostgreSQLParser.g4") {
    if (!updated.includes(PARSER_HEADER_PLACEHOLDER)) {
      throw new Error(`Expected placeholder "${PARSER_HEADER_PLACEHOLDER}" in ${filename}`)
    }
    updated = updated.replace(PARSER_HEADER_PLACEHOLDER, PARSER_TS_HEADER)
  }
  return updated
}

function runAntlrNg(args: string[], cwd: string): void {
  const pkgJsonPath = Bun.resolveSync("antlr-ng/package.json", PKG_DIR)
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
    bin?: Record<string, string> | string
  }
  const binRel = typeof pkgJson.bin === "string" ? pkgJson.bin : pkgJson.bin?.["antlr-ng"]
  if (!binRel) {
    throw new Error(`Could not find antlr-ng bin entry in ${pkgJsonPath}`)
  }
  const entryPath = resolve(dirname(pkgJsonPath), binRel)

  const proc = Bun.spawnSync([process.execPath, entryPath, ...args], {
    cwd,
    stdout: "inherit",
    stderr: "inherit",
  })
  if (proc.exitCode !== 0) {
    throw new Error(`antlr-ng failed with exit code ${proc.exitCode} for args: ${args.join(" ")}`)
  }
}

function generatePostgreSQL(stagingRoot: string): void {
  const srcDir = join(GRAMMARS_DIR, "postgresql")
  const stageDir = join(stagingRoot, "postgresql")
  const outDir = join(OUT_DIR, "postgresql")

  mkdirSync(stageDir, { recursive: true })
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })

  for (const file of ["PostgreSQLLexer.g4", "PostgreSQLParser.g4"]) {
    const raw = readFileSync(join(srcDir, file), "utf8")
    const transformed = applyPostgresHeaderEdits(raw, file)
    writeFileSync(join(stageDir, file), transformed, "utf8")
  }

  runAntlrNg(
    [
      "-Dlanguage=TypeScript",
      "--exact-output-dir",
      "-o",
      outDir,
      join(stageDir, "PostgreSQLLexer.g4"),
      join(stageDir, "PostgreSQLParser.g4"),
    ],
    stageDir,
  )

  for (const baseFile of ["PostgreSQLLexerBase.ts", "PostgreSQLParserBase.ts"]) {
    copyFileSync(join(srcDir, baseFile), join(outDir, baseFile))
  }
}

function generateSQLite(): void {
  const srcDir = join(GRAMMARS_DIR, "sqlite")
  const outDir = join(OUT_DIR, "sqlite")

  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })

  runAntlrNg(
    [
      "-Dlanguage=TypeScript",
      "--exact-output-dir",
      "-o",
      outDir,
      join(srcDir, "SQLiteLexer.g4"),
      join(srcDir, "SQLiteParser.g4"),
    ],
    srcDir,
  )
}

function main(): void {
  const stagingRoot = mkdtempSync(join(tmpdir(), "rowhound-antlr-"))
  try {
    generatePostgreSQL(stagingRoot)
    generateSQLite()
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true })
  }
}

main()
