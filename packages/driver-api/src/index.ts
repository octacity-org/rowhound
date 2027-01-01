export {
  createDriverError,
  encodeValue,
  isDriverError,
  toDriverError,
  type CellValue,
  type Column,
  type DbObject,
  type DbObjectKind,
  type Dialect,
  type Driver,
  type DriverError,
  type DriverErrorKind,
  type Extra,
  type FieldKind,
  type FieldSpec,
  type Introspector,
  type ObjectColumn,
  type ObjectConstraint,
  type ObjectDetail,
  type ObjectIndex,
  type ExecuteOptions,
  type QueryHandle,
  type Row,
  type Session,
  type TransactionState,
} from "./types.ts"

export {
  type IntrospectRequest,
  type WorkerLike,
  type WorkerMessageTarget,
  type WorkerRequest,
  type WorkerRequestPayload,
  type WorkerResponse,
  type WorkerResult,
} from "./protocol.ts"

export { serveDriver } from "./worker.ts"
export { serveSharedDriver, shareWorker } from "./shared-worker.ts"

export {
  DEFAULT_MAX_SESSIONS,
  DriverConnection,
  DriverSession,
  type DriverConnectionOptions,
  type DriverQueryHandle,
} from "./host.ts"

export {
  runDriverConformance,
  type ConformanceCheckResult,
  type ConformanceFixture,
  type ConformanceTypeCase,
} from "./conformance.ts"

export {
  cellToJsonValue,
  escapeCsvField,
  exportQueryHandle,
  formatCsvCell,
  rowToJsonObject,
  type ExportFormat,
  type ExportOptions,
  type ExportResult,
  type FetchedRows,
} from "./export.ts"

export {
  replaceFile,
  throwIfCancelled,
  writeBackupFile,
  type BackupContents,
  type BackupControl,
  type BackupOptions,
  type BackupProgress,
  type BackupResult,
  type BackupWriter,
} from "./backup.ts"
export { writeSqliteBackup } from "./backup-sqlite.ts"
export {
  importSql,
  sessionRunner,
  type ImportControl,
  type ImportOptions,
  type ImportProgress,
  type ImportResult,
  type ImportRunner,
} from "./import.ts"

export {
  generateData,
  MAX_GENERATED_ROWS,
  type GenerateControl,
  type GenerateOptions,
  type GenerateProgress,
  type GenerateResult,
} from "./generate.ts"
export { sqliteChecks } from "./sqlite-checks.ts"

export {
  allocateFreePort,
  buildSshArgs,
  classifySshStderr,
  createSystemSshTunnel,
  missingSshMessage,
  type BuildSshArgsInput,
  type CreateSshTunnelParams,
  type SshTunnelConfig,
  type SshTunnelFactory,
  type SshTunnelHandle,
  type SshTunnelPromptOptions,
  type SshTunnelSecrets,
} from "./ssh.ts"

export { type SshPrompt, type SshPromptHandler } from "./askpass-server.ts"
