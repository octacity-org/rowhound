import { createSignal, type Accessor } from "solid-js"

export type SchemaObjectKind = "table" | "view" | "materialized-view" | "other"

export interface SchemaObject {
  schema: string
  name: string
  kind: SchemaObjectKind
}

export interface SchemaColumn {
  name: string
  type: string
  nullable: boolean
  defaultValue?: string | null
  primaryKey?: boolean
}

export interface SchemaIndex {
  name: string
  columns: string[]
  unique: boolean
}

export interface SchemaConstraint {
  name: string
  kind: "primary-key" | "unique" | "foreign-key" | "check"
  columns: string[]
  referencedTable?: string
  referencedColumns?: string[]
}

export interface SchemaObjectDetail {
  columns: SchemaColumn[]
  indexes: SchemaIndex[]
  constraints: SchemaConstraint[]
}

/** Structural match for `@rowhound/driver-api`'s `Introspector`. */
export interface SchemaIntrospector {
  schemas(): Promise<string[]>
  objects(schema: string): Promise<SchemaObject[]>
  describe(schema: string, name: string): Promise<SchemaObjectDetail>
}

/** Structural match for `@rowhound/driver-api`'s `DriverConnection`. */
export interface MetadataSessionSource {
  metadataSession(): Promise<{ introspect: SchemaIntrospector }>
}

export interface SchemaTreeState {
  schemas: string[]
  loadingSchemas: boolean
  expandedSchemas: ReadonlySet<string>
  loadingObjects: ReadonlySet<string>
  objectsBySchema: Record<string, SchemaObject[]>
  expandedObjects: ReadonlySet<string>
  loadingDetails: ReadonlySet<string>
  detailsByObject: Record<string, SchemaObjectDetail>
  error: string | null
}

export interface SchemaTreeController {
  state: Accessor<SchemaTreeState>
  loadSchemas(): Promise<void>
  toggleSchema(schema: string): Promise<void>
  toggleObject(schema: string, name: string): Promise<void>
  refresh(): Promise<void>
}

export type SchemaContextTarget =
  | { kind: "schema"; schema: string }
  | { kind: "object"; schema: string; name: string; objectKind: SchemaObjectKind }
  | { kind: "member"; schema: string; objectName: string; name: string }

export interface SchemaContextMenuCallbacks {
  quoteIdentifier?: (name: string) => string
  onSelectTop100?: (sql: string) => void
  onCopyName?: (name: string) => void
}

export interface SchemaContextMenuItem {
  id: string
  label: string
  run: () => void
}

export function objectKey(schema: string, name: string): string {
  return `${schema}.${name}`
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
    items.push({
      id: "schema.copyName",
      label: "Copy name",
      run: () => copy(`${target.schema}.${target.name}`),
    })
    return items
  }

  if (target.kind === "schema") {
    return [
      {
        id: "schema.copyName",
        label: "Copy name",
        run: () => copy(target.schema),
      },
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

  async function getIntrospector(): Promise<SchemaIntrospector> {
    const session = await source.metadataSession()
    return session.introspect
  }

  async function loadSchemas(): Promise<void> {
    setState((prev) => ({ ...prev, loadingSchemas: true, error: null }))
    try {
      const introspect = await getIntrospector()
      const schemas = await introspect.schemas()
      setState((prev) => ({ ...prev, schemas, loadingSchemas: false }))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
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
      const message = err instanceof Error ? err.message : String(err)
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
      const message = err instanceof Error ? err.message : String(err)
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
      const dot = key.indexOf(".")
      if (dot > 0) {
        const schema = key.slice(0, dot)
        const name = key.slice(dot + 1)
        await fetchDetail(schema, name)
      }
    }
  }

  return {
    state,
    loadSchemas,
    toggleSchema,
    toggleObject,
    refresh,
  }
}
