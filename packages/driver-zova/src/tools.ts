import { closeSync, existsSync, openSync, readSync, rmSync, writeSync } from "node:fs"
import { resolve } from "node:path"
import { createDriverError, replaceFile } from "@rowhound/driver-api"
import type {
  NativeIndexBuild,
  NativePreparedMember,
  NativeProducer,
  NativeReplicationOptions,
  NativeStandby,
  NativeTrackingStatus,
  NativeVectorValues,
  StoreRole,
  VectorElementType,
  VectorMetric,
  ZovaNativeBinding,
  ZovaNativeDatabase,
} from "./native.ts"

/** The name that a session's `extras` has these tools under. */
export const ZOVA_TOOLS = "zovaTools"

export const STORE_ROLES: readonly StoreRole[] = ["object", "vector", "graph"]
const DEFAULT_STORE = "default"

export interface ZovaStore {
  readonly role: StoreRole
  readonly name: string
  readonly path: string
  /** The name that SQL uses for the store. */
  readonly schema: string
  readonly missing: boolean
}

/** The name of a store, or `null` for a database whose data of that kind is in the main file. */
export type StoreName = string | null

export interface ObjectInfo {
  readonly id: string
  readonly size: number
  readonly chunks: number
}

export interface KeyValueEntry {
  readonly key: Uint8Array
  readonly size: number
  /** The first bytes of the value. */
  readonly start: Uint8Array
}

/** Where a vector collection is. */
export interface InCollection {
  readonly store: StoreName
  readonly collection: string
}

/** Where a graph is. */
export interface InGraph {
  readonly store: StoreName
  readonly graph: string
}

export interface GraphEdge {
  readonly from: string
  readonly type: string
  readonly to: string
}

/** How many changed rows, and how many bytes of them, Zova keeps for a table's consumers. */
export interface TrackingLimits {
  readonly keys: number
  readonly bytes: number
}

export interface TrackedTable extends Omit<NativeTrackingStatus, "table"> {
  readonly name: string
  /** The table is gone, but not what was kept of its changes. */
  readonly dropped: boolean
}

/** How much of a file is in memory while it becomes an object, or the other way round. */
const COPY_BYTES = 1024 * 1024
/** How much of each value a list shows. */
const VALUE_START_BYTES = 120

export interface ToolContext {
  readonly db: ZovaNativeDatabase
  readonly native: ZovaNativeBinding
  readonly path: string
  readonly readOnly: boolean
  /** All rows of a query, by column name. */
  query(sql: string): Array<Record<string, unknown>>
}

const schemaOf = (role: StoreRole, name: string) =>
  name === DEFAULT_STORE ? `${role}_store` : `${role}_store_${name}`

const CONTENT_TABLE: Record<StoreRole, string> = {
  object: "_zova_objects",
  vector: "_zova_vector_collections",
  graph: "_zova_graphs",
}

/** TypeScript does not know this class yet. */
const Float16: new (source: readonly number[] | ArrayBufferLike, offset?: number, length?: number) => ArrayLike<number> & {
  readonly buffer: ArrayBuffer
} = (globalThis as any).Float16Array

/** How many digits a number of each type has at most. */
const DIGITS: Record<VectorElementType, number> = { f32: 7, f16: 4, i8: 3 }

function toElements(values: readonly number[], type: VectorElementType): NativeVectorValues {
  if (!values.every(Number.isFinite)) refuse("A vector has only numbers.")
  if (type === "f32") return new Float32Array(values)
  if (type === "f16") return new Uint16Array(new Float16(values).buffer)
  if (values.some((value) => !Number.isInteger(value) || value < -128 || value > 127)) {
    refuse("This collection holds whole numbers from -128 to 127.")
  }
  return new Int8Array(values)
}

function fromElements(values: NativeVectorValues, type: VectorElementType): number[] {
  const numbers = type === "f16" ? new Float16(values.buffer, values.byteOffset, values.length) : values
  return Array.from(numbers, (value) => Number(value.toPrecision(DIGITS[type])))
}

function checkGraphName(what: string, name: string) {
  if (!/^[\w.:-]{1,128}$/.test(name)) {
    refuse(`The ${what} has only the letters A–Z and a–z, digits, and . _ : -, unlike "${name}".`)
  }
}

const quote = (text: string) => `'${text.replaceAll("'", "''")}'`

const toBytes = (hex: string) => new Uint8Array(Buffer.from(hex, "hex"))
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex")
/** A blob in SQL. */
const blob = (hex: string) => {
  if (!/^([0-9a-f]{2})*$/i.test(hex)) refuse("Those are not bytes in hexadecimal digits.")
  return `x'${hex}'`
}

/** What follows every key that starts with `prefix`, or `null` if nothing can. */
function afterPrefix(prefix: string): string | null {
  const bytes = toBytes(prefix.replace(/(ff)+$/i, ""))
  if (bytes.length === 0) return null
  bytes[bytes.length - 1]! += 1
  return toHex(bytes)
}

const refuse = (message: string): never => {
  throw createDriverError("other", message)
}

/**
 * Zova's own features, which SQL does not reach. Each tool takes one argument that JSON can hold,
 * with bytes as hexadecimal text, and gives a value that a Worker can send.
 */
export function createZovaTools({ db, native, path, readOnly, query }: ToolContext) {
  const mustWrite = () => {
    if (readOnly) refuse("This connection is read-only.")
  }

  function listStores(): ZovaStore[] {
    return db.listStores().map(({ role, name, path }) => ({
      role,
      name,
      path,
      schema: schemaOf(role, name),
      missing: !existsSync(path),
    }))
  }

  /** The kinds of data that the main file holds itself. */
  function kindsInMain(): StoreRole[] {
    return STORE_ROLES.filter((role) => {
      const table = CONTENT_TABLE[role]
      const [known] = query(`SELECT 1 FROM main.sqlite_schema WHERE name = '${table}'`)
      return known !== undefined && query(`SELECT 1 FROM main.${table} LIMIT 1`).length > 0
    })
  }

  function checkNewStore(role: StoreRole, name: string, file: string) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(name)) {
      refuse("A store's name has up to 32 characters, starts with a letter a–z, and has only a–z, 0–9 and _.")
    }
    if (!file.endsWith(".zova")) refuse("The name of a store file must end in .zova")
    const stores = listStores().filter((store) => store.role === role)
    if (stores.some((store) => store.name === name)) refuse(`There is already ${role === "object" ? "an" : "a"} ${role} store named ${name}.`)
    return stores
  }

  function checkAttach(role: StoreRole, name: string, file: string) {
    if (checkNewStore(role, name, file).length === 0 && kindsInMain().includes(role)) {
      refuse(`The main file holds ${role} data. Move it into a store file first.`)
    }
  }

  /** Runs `work` with the database that holds a kind of data, and the name of its schema in SQL. */
  function inStore<T>(role: StoreRole, name: StoreName, work: (db: ZovaNativeDatabase, schema: string) => T): T {
    // Also makes this session see stores that others added.
    const known = listStores()
    if (name === null) return work(db, "main")
    if (!known.some((store) => store.role === role && store.name === name)) {
      refuse(`This database has no ${role} store named ${name}.`)
    }
    const view = db.store(role, name)
    try {
      return work(view, schemaOf(role, name))
    } finally {
      view.close()
    }
  }

  const hasTable = (schema: string, table: string) =>
    query(`SELECT 1 FROM ${schema}.sqlite_schema WHERE name = '${table}'`).length > 0

  const number = (value: unknown) => Number(value as number | bigint)

  function objectId(id: string): Uint8Array {
    if (!/^[0-9a-f]{64}$/i.test(id)) refuse("An object's id has 64 hexadecimal digits.")
    return toBytes(id)
  }

  /** One row more than a page tells whether there is another page. */
  function page<T>(rows: T[], limit: number): { rows: T[]; more: boolean } {
    return { rows: rows.slice(0, limit), more: rows.length > limit }
  }

  function elementsFor(db: ZovaNativeDatabase, collection: string, values: readonly number[]): NativeVectorValues {
    const { dimensions, elementType } = db.vectorCollectionInfo(collection)
    if (values.length !== dimensions) {
      refuse(`The vectors of this collection have ${dimensions} numbers, not ${values.length}.`)
    }
    return toElements(values, elementType)
  }

  /** The names of the main file's tables, without those of SQLite and Zova. */
  const userTables = () =>
    query(
      `SELECT name FROM main.sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
         AND name NOT LIKE '\\_zova\\_%' ESCAPE '\\' ORDER BY name`,
    ).map(({ name }) => name as string)

  function trackingOf(table: string): TrackedTable | null {
    try {
      const { table: name, ...status } = db.trackingStatus(table)
      return { ...status, name: name ?? table, dropped: !name }
    } catch (error) {
      if (String(error).includes("ZOVA_TRACKING_NOT_TRACKED")) return null
      throw error
    }
  }

  function trackedTables(tables: readonly string[]): TrackedTable[] {
    if (!hasTable("main", "_zova_ct_state")) return []
    const names = query("SELECT name FROM main._zova_ct_state").map(({ name }) => name as string)
    const found = names.map(trackingOf)
    // Zova keeps the old name of a renamed table there, and answers only to the new one.
    if (found.includes(null)) found.push(...tables.filter((name) => !names.includes(name)).map(trackingOf))
    const byId = new Map(found.flatMap((table) => (table ? [[table.id, table] as const] : [])))
    return [...byId.values()].sort((a, b) => (a.name < b.name ? -1 : 1))
  }

  /** The index build that later calls step. */
  let build: NativeIndexBuild | null = null

  function closeBuild() {
    if (build && !build.closed) build.close()
    build = null
  }

  function openBuild(open: () => NativeIndexBuild | null): boolean {
    mustWrite()
    closeBuild()
    build = open()
    return build !== null
  }

  function refuseDuplicate({ key }: { key: string[] }): never {
    return refuse(`The index cannot be unique: several rows have the value ${key.join(", ")}.`)
  }

  const isBusy = (error: unknown) => String(error).includes("ZOVA_BUSY")

  /** A standby refuses what only the database that it follows can do. */
  function isStandby(): boolean {
    try {
      db.preparedTransactions()
      return false
    } catch (error) {
      if (String(error).includes("ZOVA_REPLICATION_STANDBY")) return true
      throw error
    }
  }

  let producer: { native: NativeProducer; end: Promise<void>; error: unknown } | null = null
  /** The standby that `ship` brings up to date. */
  let shipping: { standby: NativeStandby; name: string; historyId: string } | null = null

  /** Gives `false` if a producer already runs somewhere. */
  function openProducer(): boolean {
    if (producer) return true
    let opened: NativeProducer
    try {
      opened = native.NativeProducer.open(path)
    } catch (error) {
      if (isBusy(error) && db.replicationStatus().producerRunning) return false
      throw error
    }
    const own = { native: opened, end: Promise.resolve(), error: null as unknown }
    own.end = opened.run().catch((error) => {
      own.error = error
    })
    producer = own
    return true
  }

  function checkProducer() {
    if (producer?.error) throw producer.error
  }

  async function stopReplicating() {
    const standby = shipping?.standby
    const running = producer
    shipping = null
    producer = null
    standby?.close()
    if (!running) return
    running.native.stop()
    await running.end
    running.native.close()
  }

  function checkNewStandby(file: string) {
    if (!file.endsWith(".zova")) refuse("The name of a standby file must end in .zova")
    for (const end of ["", "-wal", "-shm", "-standby"]) checkNewFile(file + end)
  }

  function preparedId(id: string): Uint8Array {
    if (!/^[0-9a-f]{32}$/i.test(id) || /^0+$/.test(id)) {
      refuse("The id of a prepared transaction has 32 hexadecimal digits, not all of them 0.")
    }
    return toBytes(id)
  }

  const checkNewFile = (file: string) => {
    if (existsSync(file)) refuse(`A file already exists at ${file}`)
  }

  const tools = {
    stores: () => ({ stores: listStores(), inMain: kindsInMain() }),

    createStore({ role, path: file, name = DEFAULT_STORE }: { role: StoreRole; path: string; name?: string }) {
      mustWrite()
      checkAttach(role, name, file)
      checkNewFile(file)
      native.createStore(role, file)
      try {
        db.bindStore(role, file, name)
      } catch (error) {
        // Nothing is in it yet.
        for (const end of ["", "-wal", "-shm", "-zwal"]) rmSync(file + end, { force: true })
        throw error
      }
    },

    attachStore({ role, path: file, name = DEFAULT_STORE }: { role: StoreRole; path: string; name?: string }) {
      mustWrite()
      checkAttach(role, name, file)
      if (!existsSync(file)) refuse(`There is no file at ${file}`)
      db.bindStore(role, file, name)
    },

    /** Moves the main file's data of a kind into a new store file. */
    splitStore({ role, path: file, name = DEFAULT_STORE }: { role: StoreRole; path: string; name?: string }) {
      mustWrite()
      checkNewStore(role, name, file)
      checkNewFile(resolve(file))
      return db.splitStore(role, file, name)
    },

    /** Leaves the store's file where it is. No other session may be open, or it cannot be attached again. */
    detachStore({ role, name }: { role: StoreRole; name: string }) {
      mustWrite()
      db.unbindStore(role, name)
    },

    objects({ store, after = "", limit }: { store: StoreName; after?: string; limit: number }) {
      return inStore("object", store, (_, schema) => {
        if (!hasTable(schema, "_zova_objects")) return { objects: [] as ObjectInfo[], more: false, count: 0 }
        const { rows, more } = page(
          query(
            `SELECT object_id, size_bytes, chunk_count FROM ${schema}._zova_objects
             WHERE object_id > ${blob(after)} ORDER BY object_id LIMIT ${limit + 1}`,
          ),
          limit,
        )
        const [total] = query(`SELECT count(*) AS count FROM ${schema}._zova_objects`)
        const objects = rows.map(
          ({ object_id, size_bytes, chunk_count }): ObjectInfo => ({
            id: toHex(object_id as Uint8Array),
            size: number(size_bytes),
            chunks: number(chunk_count),
          }),
        )
        return { objects, more, count: number(total!.count) }
      })
    },

    /** An object with its first bytes, or `null` if there is none with this id. */
    object({ store, id, limit }: { store: StoreName; id: string; limit: number }) {
      const key = objectId(id)
      return inStore("object", store, (db) => {
        if (!db.hasObject(key)) return null
        const size = Number(db.objectSize(key))
        return {
          id: toHex(key),
          size,
          chunks: Number(db.objectChunkCount(key)),
          bytes: new Uint8Array(db.readObjectRange(key, 0n, Math.min(size, limit))),
        }
      })
    },

    /** Gives the object's id. */
    importObject({ store, path: file }: { store: StoreName; path: string }): string {
      mustWrite()
      const source = openSync(file, "r")
      try {
        return inStore("object", store, (db) => {
          const writer = db.objectWriter()
          try {
            const part = new Uint8Array(COPY_BYTES)
            for (let size = readSync(source, part); size > 0; size = readSync(source, part)) {
              writer.write(part.slice(0, size))
            }
            return toHex(writer.finish())
          } catch (error) {
            if (!writer.closed) writer.cancel()
            throw error
          } finally {
            if (!writer.closed) writer.close()
          }
        })
      } finally {
        closeSync(source)
      }
    },

    exportObject({ store, id, path: file }: { store: StoreName; id: string; path: string }): Promise<void> {
      const key = objectId(id)
      return replaceFile(file, async (temporaryPath) => {
        const target = openSync(temporaryPath, "wx")
        try {
          inStore("object", store, (db) => {
            const size = Number(db.objectSize(key))
            for (let at = 0; at < size; ) {
              const part = db.readObjectRange(key, BigInt(at), Math.min(size - at, COPY_BYTES))
              for (let done = 0; done < part.length; ) done += writeSync(target, part, done)
              at += part.length
            }
          })
        } finally {
          closeSync(target)
        }
      })
    },

    deleteObject({ store, id }: { store: StoreName; id: string }) {
      mustWrite()
      const key = objectId(id)
      inStore("object", store, (db) => db.deleteObject(key))
    },

    namespaces() {
      if (!hasTable("main", "_zova_kv")) return []
      return query(
        `SELECT namespace, count(*) AS entries, sum(length(value)) AS bytes FROM main._zova_kv
         GROUP BY namespace ORDER BY namespace`,
      ).map(({ namespace, entries, bytes }) => ({
        namespace: namespace as Uint8Array,
        entries: number(entries),
        bytes: number(bytes),
      }))
    },

    entries({ namespace, prefix = "", after, limit }: { namespace: string; prefix?: string; after?: string; limit: number }) {
      if (!hasTable("main", "_zova_kv")) return { entries: [] as KeyValueEntry[], more: false }
      const end = afterPrefix(prefix)
      const conditions = [
        `namespace = ${blob(namespace)}`,
        `key >= ${blob(prefix)}`,
        ...(end === null ? [] : [`key < ${blob(end)}`]),
        ...(after === undefined ? [] : [`key > ${blob(after)}`]),
      ]
      const { rows, more } = page(
        query(
          `SELECT key, length(value) AS size, substr(value, 1, ${VALUE_START_BYTES}) AS start FROM main._zova_kv
           WHERE ${conditions.join(" AND ")} ORDER BY key LIMIT ${limit + 1}`,
        ),
        limit,
      )
      const entries = rows.map(
        ({ key, size, start }): KeyValueEntry => ({
          key: key as Uint8Array,
          size: number(size),
          start: start as Uint8Array,
        }),
      )
      return { entries, more }
    },

    /** A value's first bytes, or `null` if there is no such key. */
    value({ namespace, key, limit }: { namespace: string; key: string; limit: number }) {
      if (!hasTable("main", "_zova_kv")) return null
      const [row] = query(
        `SELECT length(value) AS size, substr(value, 1, ${limit}) AS start FROM main._zova_kv
         WHERE namespace = ${blob(namespace)} AND key = ${blob(key)}`,
      )
      return row ? { size: number(row.size), bytes: row.start as Uint8Array } : null
    },

    putValue({ namespace, key, value }: { namespace: string; key: string; value: string }) {
      mustWrite()
      for (const hex of [namespace, key, value]) blob(hex)
      db.kvPut(toBytes(namespace), toBytes(key), toBytes(value))
    },

    deleteValue({ namespace, key }: { namespace: string; key: string }) {
      mustWrite()
      db.kvDelete(toBytes(namespace), toBytes(key))
    },

    clearNamespace({ namespace }: { namespace: string }) {
      mustWrite()
      db.kvClearNamespace(toBytes(namespace))
    },

    collections({ store }: { store: StoreName }) {
      return inStore("vector", store, (db) =>
        db.listVectorCollections().map(({ vectorCount, ...rest }) => ({ ...rest, count: number(vectorCount) })),
      )
    },

    createCollection({
      store,
      collection,
      ...options
    }: InCollection & { dimensions: number; metric: VectorMetric; elementType: VectorElementType }) {
      mustWrite()
      inStore("vector", store, (db) => db.createVectorCollection(collection, options))
    },

    deleteCollection({ store, collection }: InCollection) {
      mustWrite()
      inStore("vector", store, (db) => db.deleteVectorCollection(collection))
    },

    vectors({ store, collection, after = "", limit }: InCollection & { after?: string; limit: number }) {
      return inStore("vector", store, (_, schema) => {
        if (!hasTable(schema, "_zova_vectors")) return { ids: [] as string[], more: false }
        const { rows, more } = page(
          query(
            `SELECT vector_id FROM ${schema}._zova_vectors WHERE vector_id > ${quote(after)} AND collection_key =
               (SELECT collection_key FROM ${schema}._zova_vector_collections WHERE name = ${quote(collection)})
             ORDER BY vector_id LIMIT ${limit + 1}`,
          ),
          limit,
        )
        return { ids: rows.map(({ vector_id }) => vector_id as string), more }
      })
    },

    /** A vector's numbers, or `null` if there is none with this id. */
    vector({ store, collection, id }: InCollection & { id: string }): number[] | null {
      return inStore("vector", store, (db) => {
        if (!db.hasVector(collection, id)) return null
        return fromElements(db.getVector(collection, id).values, db.vectorCollectionInfo(collection).elementType)
      })
    },

    putVector({ store, collection, id, values }: InCollection & { id: string; values: number[] }) {
      mustWrite()
      inStore("vector", store, (db) => db.putVector(collection, id, elementsFor(db, collection, values)))
    },

    deleteVector({ store, collection, id }: InCollection & { id: string }) {
      mustWrite()
      inStore("vector", store, (db) => db.deleteVector(collection, id))
    },

    /** The vectors that are nearest to `values`, or to the vector `near`, which is left out. */
    searchVectors({
      store,
      collection,
      limit,
      maxDistance = null,
      ...wanted
    }: InCollection & { limit: number; maxDistance?: number | null } & ({ values: number[] } | { near: string })) {
      return inStore("vector", store, (db) =>
        "near" in wanted
          ? db.searchVectorsById(collection, wanted.near, null, maxDistance, limit)
          : db.searchVectors(collection, elementsFor(db, collection, wanted.values), null, maxDistance, limit),
      )
    },

    trackedTables() {
      const tables = userTables()
      const tracked = trackedTables(tables)
      const names = new Set(tracked.map(({ name }) => name))
      return { tracked, untracked: tables.filter((name) => !names.has(name)) }
    },

    trackTable({ table, keys, bytes }: TrackingLimits & { table: string }) {
      mustWrite()
      db.trackTable(table, { keys, bytes })
    },

    setTrackingLimits({ table, keys, bytes }: TrackingLimits & { table: string }) {
      mustWrite()
      db.setTrackingBudgets(table, { keys, bytes })
    },

    untrackTable({ table }: { table: string }) {
      mustWrite()
      db.untrackTable(table)
    },

    /** Starts a consumer at the newest change. One that exists starts over there. */
    addConsumer({
      table,
      consumer,
      ...options
    }: { table: string; consumer: string; lagLimit?: number; leaseMs?: number }) {
      mustWrite()
      if (consumer.startsWith("_zova_")) refuse("The name of a consumer cannot start with _zova_.")
      db.registerTrackingConsumer(table, consumer, options)
    },

    removeConsumer({ table, consumer }: { table: string; consumer: string }) {
      mustWrite()
      db.unregisterTrackingConsumer(table, consumer)
    },

    /** Changes that the consumer has not acknowledged, from the oldest on. */
    changes({ table, consumer, after, limit }: { table: string; consumer: string; after?: string; limit: number }) {
      const { cursor, ackRevision, reachedHead, ...rest } = db.readTrackingPage(
        table,
        consumer,
        after === undefined ? null : toBytes(after),
        { limit },
      )
      return { ...rest, cursor: toHex(cursor), upTo: ackRevision, more: !reachedHead }
    },

    acknowledge({ table, consumer, revision }: { table: string; consumer: string; revision: number }) {
      mustWrite()
      db.acknowledgeTracking(table, consumer, revision)
    },

    /** Deletes changes that no consumer needs, and ends the consumers that are past their limits. */
    cleanUpTracking({ table }: { table: string }) {
      mustWrite()
      while (db.maintainTracking(table));
    },

    resetTracking({ table }: { table: string }) {
      mustWrite()
      db.resetTracking(table)
    },

    indexBuilds: () => db.indexBuilds(),

    /** Opens a build for `stepIndexBuild`. Gives `false` if the index exists already. */
    startIndexBuild({ sql }: { sql: string }): boolean {
      return openBuild(() => {
        try {
          return db.startIndexBuild(sql)
        } catch (error) {
          const refusal = db.takeIndexBuildRefusal()
          if (refusal) refuseDuplicate(refusal)
          if (String(error).includes("ZOVA_INVALID_ARGUMENT")) {
            refuse("Zova cannot build this. Write one CREATE INDEX or CREATE UNIQUE INDEX statement for a table of the main file.")
          }
          throw error
        }
      })
    },

    resumeIndexBuild({ name }: { name: string }) {
      openBuild(() => db.resumeIndexBuild(name))
    },

    /** Opens the undoing of a build for `stepIndexBuild`. */
    cancelIndexBuild({ name }: { name: string }) {
      openBuild(() => db.cancelIndexBuild(name))
    },

    /** Goes on with the open build for about this long, and at least for one step. */
    stepIndexBuild({ milliseconds }: { milliseconds: number }) {
      if (!build) return refuse("No index build is open.")
      const end = performance.now() + milliseconds
      try {
        let done: boolean
        do done = build.step()
        while (!done && performance.now() < end)
        const progress = build.progress()
        if (done) closeBuild()
        return { done, progress }
      } catch (error) {
        const violation = build.violation()
        closeBuild()
        if (violation) refuseDuplicate(violation)
        throw error
      }
    },

    replication: () => ({ ...db.replicationStatus(), standby: isStandby() }),

    /** No other session may be open. The same goes for `disableReplication` and `newHistory`. */
    enableReplication(options: NativeReplicationOptions) {
      mustWrite()
      db.enableReplication(options)
    },

    disableReplication() {
      mustWrite()
      if (db.preparedTransactions().length > 0) {
        refuse("There are prepared transactions. Commit or abort them first.")
      }
      db.disableReplication()
    },

    /** Every standby has to be created again after this. */
    newHistory() {
      mustWrite()
      db.remintHistory()
    },

    setReplicationOptions(options: NativeReplicationOptions) {
      mustWrite()
      db.setReplicationOptions(options)
    },

    /** Writes a folder that `createStandby` can use on any computer. */
    exportStandby({ folder, name }: { folder: string; name: string }) {
      mustWrite()
      checkNewFile(folder)
      db.exportBootstrap(folder, name)
    },

    /** Makes a standby of this database, or of the one that `folder` was exported from. */
    createStandby({ path: file, ...from }: { path: string } & ({ name: string } | { folder: string })) {
      checkNewStandby(file)
      if ("folder" in from) return native.NativeStandby.create(file, from.folder)
      mustWrite()
      const folder = `${file}-export`
      checkNewFile(folder)
      try {
        db.exportBootstrap(folder, from.name)
        native.NativeStandby.create(file, folder)
      } finally {
        rmSync(folder, { recursive: true, force: true })
      }
    },

    forgetStandby({ name }: { name: string }) {
      mustWrite()
      db.forgetStandby(name)
    },

    /** Turns a standby into an ordinary database. If it is this one, the session ends. */
    promoteStandby({ path: file }: { path: string }) {
      if (!existsSync(file)) refuse(`There is no file at ${file}`)
      if (resolve(file) === resolve(path)) db.close()
      try {
        native.NativeStandby.open(file).promote()
      } catch (error) {
        if (isBusy(error)) refuse("Another program or connection has the standby open. Close it first.")
        if (String(error).includes("ZOVA_REPLICATION_NEEDS_BOOTSTRAP")) refuse("The file is not a standby.")
        throw error
      }
    },

    startProducer() {
      mustWrite()
      if (!openProducer()) refuse("The producer already runs, here or in another program.")
    },

    /** Fails if the producer that this session started has ended. */
    checkProducer,

    /** Opens a standby for `ship`, and runs the producer if nothing else does. */
    async startShipping({ path: file, name }: { path: string; name: string }) {
      mustWrite()
      if (!existsSync(file)) refuse(`There is no file at ${file}`)
      await stopReplicating()
      let standby: NativeStandby
      try {
        standby = native.NativeStandby.open(file)
      } catch (error) {
        if (isBusy(error)) return refuse("Another program is updating the standby.")
        if (String(error).includes("ZOVA_REPLICATION_NEEDS_BOOTSTRAP")) return refuse("The file is not a standby.")
        throw error
      }
      const { historyId } = db.replicationStatus()
      shipping = { standby, name, historyId }
      if (standby.positions().received.historyId !== historyId) {
        await stopReplicating()
        refuse("The standby follows another history than this database has now. Create it again.")
      }
      openProducer()
    },

    /** Brings the standby closer to what is committed now, for about this long. */
    ship({ milliseconds }: { milliseconds: number }) {
      if (!shipping) return refuse("No standby is open.")
      checkProducer()
      const { standby, name, historyId } = shipping
      const target = native.commitTokenPosition(db.commitToken()).k
      const end = performance.now() + milliseconds
      const start = standby.positions()
      let received = start.received.k
      // What an interrupted run had received.
      if (start.applied.k < received) standby.apply()
      while (received < target) {
        try {
          standby.receive(db.readEnvelope(historyId, received + 1))
          received++
          standby.apply(1)
        } catch (error) {
          if (!String(error).includes("ZOVA_REPLICATION_ENVELOPE_NOT_READY")) throw error
          Bun.sleepSync(5)
        }
        if (performance.now() >= end) break
      }
      const now = standby.positions()
      if (now.received.k > start.received.k || now.applied.k > start.applied.k) {
        db.acknowledge(name, now.received, now.applied)
      }
      return { applied: now.applied.k, target }
    },

    stopReplicating,

    /** The ids of the transactions that wait for a decision. */
    preparedTransactions: () => db.preparedTransactions().map(({ xid }) => toHex(xid)),

    /** Runs statements that take effect once the transaction is committed by its id, which this gives. */
    prepareTransaction({ sql, id, readStores = false }: { sql: string; id?: string; readStores?: boolean }): string {
      mustWrite()
      const bytes = id === undefined ? crypto.getRandomValues(new Uint8Array(16)) : preparedId(id)
      const stores = readStores ? listStores().map(({ role, name }): NativePreparedMember => ({ kind: role, name })) : []
      db.beginPreparable([{ kind: "main" }], stores)
      try {
        db.exec(sql)
        if (!db.inTransaction()) {
          refuse("The statements ended the transaction, so nothing was prepared. Leave out COMMIT and ROLLBACK.")
        }
        db.prepareTransaction(bytes)
      } catch (error) {
        if (db.inTransaction()) db.exec("ROLLBACK")
        throw error
      }
      return toHex(bytes)
    },

    preparedOutcome: ({ id }: { id: string }) => db.preparedOutcome(preparedId(id)),

    /** Gives what was decided, which may be an earlier decision than this one. */
    resolvePrepared({ id, decision }: { id: string; decision: "commit" | "abort" }) {
      mustWrite()
      return db.resolvePrepared(preparedId(id), decision).outcome
    },

    forgetPrepared({ id }: { id: string }) {
      mustWrite()
      db.forgetPrepared(preparedId(id))
    },

    graphs({ store }: { store: StoreName }) {
      return inStore("graph", store, (db) =>
        db.listGraphs().map(({ name, nodeCount, edgeCount }) => ({
          name,
          nodes: number(nodeCount),
          edges: number(edgeCount),
        })),
      )
    },

    createGraph({ store, graph }: InGraph) {
      mustWrite()
      checkGraphName("name of a graph", graph)
      inStore("graph", store, (db) => db.createGraph(graph))
    },

    deleteGraph({ store, graph }: InGraph) {
      mustWrite()
      inStore("graph", store, (db) => db.deleteGraph(graph))
    },

    nodes({ store, graph, after = "", limit }: InGraph & { after?: string; limit: number }) {
      return inStore("graph", store, (_, schema) => {
        const { rows, more } = page(
          query(
            `SELECT node_id, kind FROM ${schema}._zova_graph_nodes WHERE node_id > ${quote(after)} AND graph_key =
               (SELECT graph_key FROM ${schema}._zova_graphs WHERE name = ${quote(graph)})
             ORDER BY node_id LIMIT ${limit + 1}`,
          ),
          limit,
        )
        return { nodes: rows.map(({ node_id, kind }) => ({ id: node_id as string, kind: kind as string })), more }
      })
    },

    /** A node with up to `limit` edges in each direction, or `null` if there is none with this id. */
    node({ store, graph, node, limit }: InGraph & { node: string; limit: number }) {
      return inStore("graph", store, (db) => {
        if (!db.hasGraphNode(graph, node)) return null
        const { kind, targetType, targetNamespace, targetRef } = db.getGraphNode(graph, node)
        const near = (direction: "outgoing" | "incoming") =>
          db
            .graphNeighbors({ graphName: graph, nodeId: node, direction, limit })
            .map(({ nodeId, kind, edgeType }) => ({ node: nodeId, kind, type: edgeType }))
        return {
          kind,
          targetType,
          targetNamespace,
          targetRef,
          outgoing: near("outgoing"),
          incoming: near("incoming"),
        }
      })
    },

    /** The first nodes of a graph, and the edges between them. */
    graph({ store, graph, nodes: nodeLimit, edges: edgeLimit }: InGraph & { nodes: number; edges: number }) {
      return inStore("graph", store, (db) => {
        const scan = db.graphScan({ graphName: graph, nodeLimit, edgeLimit })
        const ids = new Map(scan.nodes.map(({ nodeKey, nodeId }) => [nodeKey, nodeId]))
        const edges = scan.edges.flatMap(({ sourceNodeKey, edgeType, targetNodeKey }): GraphEdge[] => {
          const from = ids.get(sourceNodeKey)
          const to = ids.get(targetNodeKey)
          return from === undefined || to === undefined ? [] : [{ from, type: edgeType, to }]
        })
        return {
          nodes: scan.nodes.map(({ nodeId, kind }) => ({ id: nodeId, kind })),
          edges,
          more: scan.hasMoreNodes || scan.hasMoreEdges,
        }
      })
    },

    putNode({
      store,
      graph,
      node,
      ...rest
    }: InGraph & { node: string; kind: string; targetType: string; targetNamespace?: string; targetRef?: string }) {
      mustWrite()
      checkGraphName("kind of a node", rest.kind)
      inStore("graph", store, (db) => db.putGraphNode({ graphName: graph, nodeId: node, ...rest }))
    },

    deleteNode({ store, graph, node }: InGraph & { node: string }) {
      mustWrite()
      inStore("graph", store, (db) => db.deleteGraphNode(graph, node))
    },

    putEdge({ store, graph, from, type, to }: InGraph & GraphEdge) {
      mustWrite()
      checkGraphName("type of an edge", type)
      inStore("graph", store, (db) =>
        db.putGraphEdge({ graphName: graph, fromNodeId: from, edgeType: type, toNodeId: to }),
      )
    },

    deleteEdge({ store, graph, from, type, to }: InGraph & GraphEdge) {
      mustWrite()
      inStore("graph", store, (db) =>
        db.deleteGraphEdge({ graphName: graph, fromNodeId: from, edgeType: type, toNodeId: to }),
      )
    },
  }

  return {
    tools,
    /** Ends what goes on between calls. */
    async close() {
      closeBuild()
      await stopReplicating()
    },
  }
}

export type ZovaTools = ReturnType<typeof createZovaTools>["tools"]
export type ZovaToolArgs<K extends keyof ZovaTools> = Parameters<ZovaTools[K]> extends [infer A] ? A : {}
export type ZovaCall = <K extends keyof ZovaTools>(
  tool: K,
  args: ZovaToolArgs<K>,
) => Promise<Awaited<ReturnType<ZovaTools[K]>>>

/** Calls the tools through a session's extras, as `DriverSession.extra` runs them. */
export function zovaCall(extra: (name: string, text: string) => Promise<unknown>): ZovaCall {
  return (tool, args) => extra(ZOVA_TOOLS, JSON.stringify({ tool, args })) as Promise<any>
}

export async function runZovaTool(tools: ZovaTools, text: string): Promise<unknown> {
  const { tool, args } = JSON.parse(text) as { tool: keyof ZovaTools; args: never }
  if (!Object.hasOwn(tools, tool)) refuse(`Unknown Zova tool: ${tool}`)
  return tools[tool](args)
}
