import { createSignal, type Accessor } from "solid-js"
import {
  toDriverError,
  type DbObject,
  type DbObjectKind,
  type DriverConnection,
  type Introspector,
  type ObjectDetail,
} from "@rowhound/driver-api"

export type { DbObject, DbObjectKind, Introspector, ObjectDetail }

/** Matches `DriverConnection.metadata()` so browsing never waits behind a running query. */
export interface MetadataSessionSource {
  metadata(): Promise<{ introspect: Introspector }>
}

// Compile-time check: a real DriverConnection must be assignable to MetadataSessionSource.
type _AssertDriverConnectionCompatible = DriverConnection extends MetadataSessionSource
  ? true
  : never
const _driverConnectionCheck: _AssertDriverConnectionCompatible = true
void _driverConnectionCheck

export interface SchemaTreeState {
  schemas: string[]
  loadingSchemas: boolean
  expandedSchemas: ReadonlySet<string>
  loadingObjects: ReadonlySet<string>
  objectsBySchema: Record<string, DbObject[]>
  expandedObjects: ReadonlySet<string>
  loadingDetails: ReadonlySet<string>
  detailsByObject: Record<string, ObjectDetail>
  error: string | null
}

export interface SchemaTreeController {
  state: Accessor<SchemaTreeState>
  loadSchemas(): Promise<void>
  toggleSchema(schema: string): Promise<void>
  toggleObject(schema: string, name: string): Promise<void>
  /** Loads a schema's objects, or a table's detail, unless they are loaded or loading already. */
  ensureObjects(schema: string): Promise<void>
  ensureDetail(schema: string, name: string): Promise<void>
  refresh(): Promise<void>
}

export type SchemaContextTarget =
  | { kind: "schema"; schema: string }
  | { kind: "object"; schema: string; name: string; objectKind: DbObjectKind }
  | { kind: "member"; schema: string; objectName: string; name: string }

export interface SchemaContextMenuCallbacks {
  quoteIdentifier?: (name: string) => string
  onSelectTop100?: (sql: string) => void
  onCopyName?: (name: string) => void
  onBackUp?: (scope: { schema: string; table?: string }) => void
  onDiagram?: (schema: string) => void
  /** Left out for a connection that cannot write. */
  onGenerate?: (scope: { schema: string; table?: string }) => void
}

export interface SchemaContextMenuItem {
  id: string
  label: string
  run: () => void
}

export function objectKey(schema: string, name: string): string {
  return JSON.stringify([schema, name])
}

export function parseObjectKey(key: string): [schema: string, name: string] | null {
  try {
    const parsed: unknown = JSON.parse(key)
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string"
    ) {
      return [parsed[0], parsed[1]]
    }
    return null
  } catch {
    return null
  }
}

export function defaultQuoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

export function buildSelectTop100Sql(
  schema: string,
  name: string,
  quoteIdentifier: (id: string) => string = defaultQuoteIdentifier,
): string {
  return `SELECT * FROM ${quoteIdentifier(schema)}.${quoteIdentifier(name)} LIMIT 100;`
}

export function getSchemaContextMenuItems(
  target: SchemaContextTarget,
  callbacks: SchemaContextMenuCallbacks = {},
): SchemaContextMenuItem[] {
  const quote = callbacks.quoteIdentifier ?? defaultQuoteIdentifier
  const copy = (text: string) => callbacks.onCopyName?.(text)

  if (target.kind === "object") {
    const items: SchemaContextMenuItem[] = []
    if (
      target.objectKind === "table" ||
      target.objectKind === "view" ||
      target.objectKind === "materialized-view"
    ) {
      items.push({
        id: "schema.selectTop100",
        label: "Select top 100",
        run: () => callbacks.onSelectTop100?.(buildSelectTop100Sql(target.schema, target.name, quote)),
      })
    }
    items.push(
      {
        id: "schema.copyName",
        label: "Copy name",
        run: () => copy(`${target.schema}.${target.name}`),
      },
      {
        id: "schema.backUp",
        label: "Back up to SQL…",
        run: () => callbacks.onBackUp?.({ schema: target.schema, table: target.name }),
      },
    )
    if (callbacks.onGenerate && target.objectKind === "table") {
      items.push({
        id: "schema.generate",
        label: "Generate data…",
        run: () => callbacks.onGenerate?.({ schema: target.schema, table: target.name }),
      })
    }
    return items
  }

  if (target.kind === "schema") {
    return [
      {
        id: "schema.copyName",
        label: "Copy name",
        run: () => copy(target.schema),
      },
      {
        id: "schema.diagram",
        label: "Show diagram",
        run: () => callbacks.onDiagram?.(target.schema),
      },
      {
        id: "schema.backUp",
        label: "Back up to SQL…",
        run: () => callbacks.onBackUp?.({ schema: target.schema }),
      },
      ...(callbacks.onGenerate
        ? [
            {
              id: "schema.generate",
              label: "Generate data…",
              run: () => callbacks.onGenerate?.({ schema: target.schema }),
            },
          ]
        : []),
    ]
  }

  return [
    {
      id: "schema.copyName",
      label: "Copy name",
      run: () => copy(target.name),
    },
  ]
}

export function createSchemaTreeController(
  source: MetadataSessionSource,
): SchemaTreeController {
  const [state, setState] = createSignal<SchemaTreeState>({
    schemas: [],
    loadingSchemas: false,
    expandedSchemas: new Set<string>(),
    loadingObjects: new Set<string>(),
    objectsBySchema: {},
    expandedObjects: new Set<string>(),
    loadingDetails: new Set<string>(),
    detailsByObject: {},
    error: null,
  })

  async function getIntrospector(): Promise<Introspector> {
    const session = await source.metadata()
    return session.introspect
  }

  async function loadSchemas(): Promise<void> {
    setState((prev) => ({ ...prev, loadingSchemas: true, error: null }))
    try {
      const introspect = await getIntrospector()
      const schemas = await introspect.schemas()
      setState((prev) => ({ ...prev, schemas, loadingSchemas: false }))
    } catch (err) {
      const message = toDriverError(err).message
      setState((prev) => ({ ...prev, loadingSchemas: false, error: message }))
    }
  }

  async function fetchObjects(schema: string): Promise<void> {
    setState((prev) => {
      const nextLoading = new Set(prev.loadingObjects)
      nextLoading.add(schema)
      return { ...prev, loadingObjects: nextLoading, error: null }
    })
    try {
      const introspect = await getIntrospector()
      const objects = await introspect.objects(schema)
      setState((prev) => {
        const nextLoading = new Set(prev.loadingObjects)
        nextLoading.delete(schema)
        return {
          ...prev,
          loadingObjects: nextLoading,
          objectsBySchema: { ...prev.objectsBySchema, [schema]: objects },
        }
      })
    } catch (err) {
      const message = toDriverError(err).message
      setState((prev) => {
        const nextLoading = new Set(prev.loadingObjects)
        nextLoading.delete(schema)
        return { ...prev, loadingObjects: nextLoading, error: message }
      })
    }
  }

  async function fetchDetail(schema: string, name: string): Promise<void> {
    const key = objectKey(schema, name)
    setState((prev) => {
      const nextLoading = new Set(prev.loadingDetails)
      nextLoading.add(key)
      return { ...prev, loadingDetails: nextLoading, error: null }
    })
    try {
      const introspect = await getIntrospector()
      const detail = await introspect.describe(schema, name)
      setState((prev) => {
        const nextLoading = new Set(prev.loadingDetails)
        nextLoading.delete(key)
        return {
          ...prev,
          loadingDetails: nextLoading,
          detailsByObject: { ...prev.detailsByObject, [key]: detail },
        }
      })
    } catch (err) {
      const message = toDriverError(err).message
      setState((prev) => {
        const nextLoading = new Set(prev.loadingDetails)
        nextLoading.delete(key)
        return { ...prev, loadingDetails: nextLoading, error: message }
      })
    }
  }

  async function toggleSchema(schema: string): Promise<void> {
    const current = state()
    const isExpanded = current.expandedSchemas.has(schema)
    const nextExpanded = new Set(current.expandedSchemas)
    if (isExpanded) {
      nextExpanded.delete(schema)
      setState((prev) => ({ ...prev, expandedSchemas: nextExpanded }))
      return
    }

    nextExpanded.add(schema)
    setState((prev) => ({ ...prev, expandedSchemas: nextExpanded }))
    if (!(schema in current.objectsBySchema)) {
      await fetchObjects(schema)
    }
  }

  async function toggleObject(schema: string, name: string): Promise<void> {
    const key = objectKey(schema, name)
    const current = state()
    const isExpanded = current.expandedObjects.has(key)
    const nextExpanded = new Set(current.expandedObjects)
    if (isExpanded) {
      nextExpanded.delete(key)
      setState((prev) => ({ ...prev, expandedObjects: nextExpanded }))
      return
    }

    nextExpanded.add(key)
    setState((prev) => ({ ...prev, expandedObjects: nextExpanded }))
    if (!(key in current.detailsByObject)) {
      await fetchDetail(schema, name)
    }
  }

  /** Loads that `ensure…` started and that still run. */
  const pending = new Map<string, Promise<void>>()

  function once(key: string, load: () => Promise<void>): Promise<void> {
    const running = pending.get(key)
    if (running) return running
    const started = load().finally(() => pending.delete(key))
    pending.set(key, started)
    return started
  }

  async function ensureObjects(schema: string): Promise<void> {
    if (schema in state().objectsBySchema) return
    await once(schema, () => fetchObjects(schema))
  }

  async function ensureDetail(schema: string, name: string): Promise<void> {
    const key = objectKey(schema, name)
    if (key in state().detailsByObject) return
    await once(key, () => fetchDetail(schema, name))
  }

  async function refresh(): Promise<void> {
    const expandedSchemas = [...state().expandedSchemas]
    const expandedObjects = [...state().expandedObjects]

    setState((prev) => ({
      ...prev,
      objectsBySchema: {},
      detailsByObject: {},
      error: null,
    }))

    await loadSchemas()

    for (const schema of expandedSchemas) {
      await fetchObjects(schema)
    }
    for (const key of expandedObjects) {
      const pair = parseObjectKey(key)
      if (pair) {
        await fetchDetail(pair[0], pair[1])
      }
    }
  }

  return {
    state,
    loadSchemas,
    toggleSchema,
    toggleObject,
    ensureObjects,
    ensureDetail,
    refresh,
  }
}
