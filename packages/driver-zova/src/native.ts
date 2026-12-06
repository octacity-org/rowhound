export interface NativeOpenOptions {
  readOnly?: boolean
  busyTimeoutMs?: number
}

export interface NativeStatement {
  readonly closed: boolean
  close(): void
  parameterCount(): number
  parameterIndex(name: string): number | null
  bindNull(index: number): void
  bindInteger(index: number, value: bigint): void
  bindFloat(index: number, value: number): void
  bindText(index: number, value: string): void
  bindBlob(index: number, value: Uint8Array): void
  step(): string
  reset(): void
  clearBindings(): void
  columnCount(): number
  columnName(index: number): string
  columnType(index: number): string
  columnInteger(index: number): bigint
  columnFloat(index: number): number
  columnText(index: number): string | null
  columnBlob(index: number): Uint8Array | null
}

export interface ZovaNativeDatabase {
  readonly closed: boolean
  close(): void
  exec(sql: string): void
  prepare(sql: string): NativeStatement
  changes(): bigint
  totalChanges(): bigint
}

export interface ZovaNativeDatabaseConstructor {
  create(path: string): ZovaNativeDatabase
  createMemory(): ZovaNativeDatabase
  open(path: string, options?: NativeOpenOptions | null): ZovaNativeDatabase
}

export interface ZovaNativeBinding {
  NativeDatabase: ZovaNativeDatabaseConstructor
}

let cachedBinding: ZovaNativeBinding | null = null

/**
 * Loads the platform's Zova `.node` addon by a fixed module path rather than
 * napi-rs's runtime filesystem search, so `bun build --compile` can embed the
 * target platform binary directly (#3, #15).
 */
export function loadZovaNative(): ZovaNativeBinding {
  if (cachedBinding) {
    return cachedBinding
  }

  if (process.platform === "win32" && process.arch === "x64") {
    cachedBinding = require("zova-db-windows-x64/zova.win32-x64-msvc.node") as ZovaNativeBinding
    return cachedBinding
  }
  if (process.platform === "darwin" && process.arch === "arm64") {
    cachedBinding = require("zova-db-darwin-arm64/zova.darwin-arm64.node") as ZovaNativeBinding
    return cachedBinding
  }
  if (process.platform === "darwin" && process.arch === "x64") {
    cachedBinding = require("zova-db-darwin-x64/zova.darwin-x64.node") as ZovaNativeBinding
    return cachedBinding
  }
  if (process.platform === "linux" && process.arch === "x64") {
    cachedBinding = require("zova-db-linux-x64-gnu/zova.linux-x64-gnu.node") as ZovaNativeBinding
    return cachedBinding
  }
  if (process.platform === "linux" && process.arch === "arm64") {
    cachedBinding = require("zova-db-linux-arm64-gnu/zova.linux-arm64-gnu.node") as ZovaNativeBinding
    return cachedBinding
  }

  throw new Error(
    `Zova has no native addon for ${process.platform}-${process.arch} (Windows ARM64 is not supported by zova-js)`,
  )
}
