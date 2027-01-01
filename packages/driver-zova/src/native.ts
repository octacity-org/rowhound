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

export type StoreRole = "object" | "vector" | "graph"

export interface NativeStoreInfo {
  role: StoreRole
  name: string
  slot: number
  path: string
}

export interface NativeSplitStoreCounts {
  objects: bigint
  vectorCollections: bigint
  vectors: bigint
  graphs: bigint
  nodes: bigint
  edges: bigint
}

/** Writes an object in parts. */
export interface NativeObjectWriter {
  readonly closed: boolean
  write(data: Uint8Array): void
  /** Gives the object's id. */
  finish(): Uint8Array
  cancel(): void
  close(): void
}

export type VectorMetric = "cosine" | "l2" | "dot"
export type VectorElementType = "f32" | "f16" | "i8"
/** 16-bit floats come as the bits of each. */
export type NativeVectorValues = Float32Array | Uint16Array | Int8Array

export interface NativeVectorCollection {
  name: string
  dimensions: number
  metric: VectorMetric
  elementType: VectorElementType
  vectorCount: bigint
}

export interface NativeVectorMatch {
  id: string
  distance: number
}

export interface NativeGraphNode {
  graphName: string
  nodeId: string
  kind: string
  targetType: string
  targetNamespace?: string
  targetRef?: string
}

export interface NativeGraphEdge {
  graphName: string
  fromNodeId: string
  edgeType: string
  toNodeId: string
}

/** A value of a changed row. */
export type TrackedValue = bigint | number | string | Uint8Array | null

export interface NativeTrackingBudgets {
  keys: number
  bytes: number
}

export interface NativeTrackingStatus {
  id: number
  /** Missing once the table was dropped. */
  table?: string | null
  head: number
  rowsRetained: number
  bytesRetained: number
  budgets: NativeTrackingBudgets
  /** How many changes of the table failed because of the limits. */
  refused: number
  consumers: { name: string; revision: number; lag: number; expiry?: string | null; stale: boolean }[]
}

export interface NativeTrackingEntry {
  revision: number
  key: TrackedValue[]
  row?: TrackedValue[] | null
  deleted: boolean
}

export interface NativeIndexBuildProgress {
  phase: string
  runDone: number
  runTotal: number
  /** Changes that others made since the build began, which it still has to add. */
  backlogEntries: number
  cancelEntries: number
}

/** An index that is built while others use the table. Closing it keeps what is done. */
export interface NativeIndexBuild {
  readonly closed: boolean
  /** Gives `true` once the index is complete, or once its cancellation is. */
  step(): boolean
  progress(): NativeIndexBuildProgress
  violation(): { at: string; key: string[] } | null
  close(): void
}

export interface NativeIndexBuildStatus {
  name: string
  table: string
  targetSql: string
  state: string
  unique: boolean
}

/** What happens when more is kept for the standbys than the limits allow. */
export type ReplicationPolicy = "invalidate" | "retain" | "backpressure"

/** A limit that is left out is Zova's own. */
export interface NativeReplicationOptions {
  policy: ReplicationPolicy
  copyLagLimitBytes?: number
  retentionLimitBytes?: number
}

/** A point in the history of a replicated database. */
export interface NativeReplicationPosition {
  historyId: string
  k: number
}

export interface NativeReplicationStatus {
  enabled: boolean
  historyId: string
  lastK: number
  /** What was committed and is not in the history yet. */
  copyLagBytes: number
  retainedBytes: number
  producerRunning: boolean
  invalidation?: { reason: string; lastValidK: number; timeMs: number } | null
}

/** Copies commits into the history. */
export interface NativeProducer {
  /** Runs on a thread of its own until `stop`. */
  run(): Promise<void>
  stop(): void
  close(): void
}

/** A read-only copy that follows a replicated database. */
export interface NativeStandby {
  receive(envelope: Uint8Array): void
  /** Gives how many it applied. */
  apply(maxEnvelopes?: number): number
  positions(): { received: NativeReplicationPosition; applied: NativeReplicationPosition }
  /** Makes it an ordinary database, and closes it whatever happens. */
  promote(): NativeReplicationPosition
  close(): void
}

export interface NativePreparedMember {
  kind: "main" | StoreRole
  name?: string
}

export type PreparedOutcome = "unknown" | "prepared" | "committed" | "aborted"

export interface ZovaNativeDatabase {
  readonly closed: boolean
  close(): void
  exec(sql: string): void
  prepare(sql: string): NativeStatement
  changes(): bigint
  totalChanges(): bigint
  inTransaction(): boolean
  /** Also brings this handle's schemas up to date with stores that others added or removed. */
  listStores(): NativeStoreInfo[]
  /** A handle that works on one store. It has to be closed after use. */
  store(role: StoreRole, name: string): ZovaNativeDatabase
  bindStore(role: StoreRole, path: string, name?: string): void
  splitStore(role: StoreRole, path: string, name?: string): NativeSplitStoreCounts
  unbindStore(role: StoreRole, name?: string): void
  hasObject(id: Uint8Array): boolean
  objectSize(id: Uint8Array): bigint
  objectChunkCount(id: Uint8Array): bigint
  readObjectRange(id: Uint8Array, offset: bigint, size: number): Uint8Array
  objectWriter(): NativeObjectWriter
  deleteObject(id: Uint8Array): void
  kvPut(namespace: Uint8Array, key: Uint8Array, value: Uint8Array): void
  kvDelete(namespace: Uint8Array, key: Uint8Array): void
  kvClearNamespace(namespace: Uint8Array): void
  listVectorCollections(): NativeVectorCollection[]
  vectorCollectionInfo(name: string): NativeVectorCollection
  createVectorCollection(
    name: string,
    options: { dimensions: number; metric: VectorMetric; elementType: VectorElementType },
  ): void
  deleteVectorCollection(name: string): void
  hasVector(collection: string, id: string): boolean
  getVector(collection: string, id: string): { id: string; values: NativeVectorValues }
  putVector(collection: string, id: string, values: NativeVectorValues): void
  deleteVector(collection: string, id: string): void
  searchVectors(
    collection: string,
    query: NativeVectorValues,
    candidateIds: string[] | null,
    maxDistance: number | null,
    limit: number,
  ): NativeVectorMatch[]
  /** Leaves out the vector itself. */
  searchVectorsById(
    collection: string,
    id: string,
    candidateIds: string[] | null,
    maxDistance: number | null,
    limit: number,
  ): NativeVectorMatch[]
  trackTable(table: string, budgets: NativeTrackingBudgets): void
  untrackTable(table: string): void
  setTrackingBudgets(table: string, budgets: NativeTrackingBudgets): void
  registerTrackingConsumer(table: string, consumer: string, options?: { lagLimit?: number; leaseMs?: number }): number
  unregisterTrackingConsumer(table: string, consumer: string): void
  readTrackingPage(
    table: string,
    consumer: string,
    cursor: Uint8Array | null,
    options: { limit: number },
  ): {
    entries: NativeTrackingEntry[]
    columns: string[]
    cursor: Uint8Array
    ackRevision: number
    head: number
    reachedHead: boolean
  }
  acknowledgeTracking(table: string, consumer: string, revision: number): void
  /** Gives `true` while there is more to clean up. */
  maintainTracking(table: string): boolean
  resetTracking(table: string): void
  trackingStatus(table: string): NativeTrackingStatus
  /** Gives `null` if the index exists and the statement says IF NOT EXISTS. */
  startIndexBuild(sql: string): NativeIndexBuild | null
  resumeIndexBuild(name: string): NativeIndexBuild
  /** The build that this gives undoes the index, and has to be stepped like any other. */
  cancelIndexBuild(name: string): NativeIndexBuild
  /** Why the last start failed, if duplicate values were the reason. */
  takeIndexBuildRefusal(): { at: string; key: string[] } | null
  indexBuilds(): NativeIndexBuildStatus[]
  enableReplication(options: NativeReplicationOptions): void
  disableReplication(): void
  setReplicationOptions(options: NativeReplicationOptions): void
  remintHistory(): void
  replicationStatus(): NativeReplicationStatus
  /** Names a point of the history that has everything committed so far. */
  commitToken(): Uint8Array
  readEnvelope(historyId: string, k: number): Uint8Array
  /** Copies the database into a folder that does not exist yet. */
  exportBootstrap(folder: string, standbyName: string): NativeReplicationPosition
  acknowledge(standbyName: string, received: NativeReplicationPosition, applied: NativeReplicationPosition): void
  forgetStandby(standbyName: string): void
  beginPreparable(writes: NativePreparedMember[], reads: NativePreparedMember[]): void
  prepareTransaction(id: Uint8Array): unknown
  preparedTransactions(): { xid: Uint8Array; installed: boolean }[]
  preparedOutcome(id: Uint8Array): PreparedOutcome
  resolvePrepared(id: Uint8Array, decision: "commit" | "abort"): { outcome: PreparedOutcome }
  forgetPrepared(id: Uint8Array): boolean
  listGraphs(): { name: string; nodeCount: bigint; edgeCount: bigint }[]
  createGraph(name: string): void
  deleteGraph(name: string): void
  hasGraphNode(graph: string, nodeId: string): boolean
  getGraphNode(graph: string, nodeId: string): NativeGraphNode
  putGraphNode(node: NativeGraphNode): void
  /** Deletes the node's edges too. */
  deleteGraphNode(graph: string, nodeId: string): void
  putGraphEdge(edge: NativeGraphEdge): void
  deleteGraphEdge(edge: NativeGraphEdge): void
  graphNeighbors(options: {
    graphName: string
    nodeId: string
    direction: "outgoing" | "incoming"
    limit: number
  }): { nodeId: string; kind: string; edgeType: string }[]
  graphScan(options: { graphName: string; nodeLimit: number; edgeLimit: number }): {
    nodes: { nodeKey: bigint; nodeId: string; kind: string }[]
    edges: { sourceNodeKey: bigint; edgeType: string; targetNodeKey: bigint }[]
    hasMoreNodes: boolean
    hasMoreEdges: boolean
  }
}

export interface ZovaNativeDatabaseConstructor {
  create(path: string): ZovaNativeDatabase
  createMemory(): ZovaNativeDatabase
  open(path: string, options?: NativeOpenOptions | null): ZovaNativeDatabase
}

export interface ZovaNativeBinding {
  NativeDatabase: ZovaNativeDatabaseConstructor
  NativeProducer: { open(path: string): NativeProducer }
  NativeStandby: {
    /** Makes a standby out of an exported folder. */
    create(path: string, folder: string): void
    open(path: string): NativeStandby
  }
  createStore(role: StoreRole, path: string): void
  commitTokenPosition(token: Uint8Array): NativeReplicationPosition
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
  if (process.platform === "linux" && process.arch === "x64") {
    cachedBinding = require("zova-db-linux-x64-gnu/zova.linux-x64-gnu.node") as ZovaNativeBinding
    return cachedBinding
  }
  if (process.platform === "linux" && process.arch === "arm64") {
    cachedBinding = require("zova-db-linux-arm64-gnu/zova.linux-arm64-gnu.node") as ZovaNativeBinding
    return cachedBinding
  }

  throw new Error(
    `Zova has no native addon for ${process.platform}-${process.arch} (Zova does not support Intel Macs or Windows on ARM)`,
  )
}
