import type { CanvasCommand } from "@solo/solid"
import type { ObjectDetail } from "@rowhound/driver-api"
import { MONO_FONT, mixColours, type ShellTheme } from "../shell/theme"

export interface DiagramColumn {
  readonly name: string
  readonly type: string
  readonly key: "primary" | "foreign" | null
}

export interface DiagramTable {
  /** Unique in the diagram: the table's name, with its schema if that is another one. */
  readonly name: string
  /** For a table of another schema, only the columns that a link needs. */
  readonly columns: readonly DiagramColumn[]
  readonly external: boolean
  /** Where the table is, or `null` for a node of a graph. */
  readonly source: { readonly schema: string; readonly name: string } | null
  readonly width: number
  readonly height: number
}

/** A foreign key, from the table that has it to the one that it refers to. */
export interface DiagramLink {
  readonly from: string
  readonly fromColumns: readonly string[]
  readonly to: string
  readonly toColumns: readonly string[]
  /** A row can do without the link. */
  readonly optional: boolean
  /** At most one row has each link. */
  readonly single: boolean
  /** An edge of a graph, which has an arrow instead of the signs for how many rows there are. */
  readonly arrow?: boolean
}

export interface DiagramModel {
  readonly tables: readonly DiagramTable[]
  readonly links: readonly DiagramLink[]
}

export interface Point {
  readonly x: number
  readonly y: number
}
export type Positions = Readonly<Record<string, Point>>

/** What the pane shows: the diagram's point at its top left, and the zoom. */
export interface Viewport extends Point {
  readonly zoom: number
}

export const TITLE_HEIGHT = 28
export const ROW_HEIGHT = 20
const FONT_SIZE = 12
/** A little over the width of Menlo, Consolas and DejaVu Sans Mono's characters. */
const CHARACTER = FONT_SIZE * 0.61
const PADDING = 10
const KEY_WIDTH = 24
const MAX_NAME = 28
const MAX_TYPE = 18
const LAYER_GAP = 90
const TABLE_GAP = 28
const GROUP_GAP = 60
const MIN_ZOOM = 0.1
const MAX_ZOOM = 2
const READABLE_ZOOM = 0.8
/** How much of its colour something keeps that the chosen table or link has nothing to do with. */
const FADED = 0.3
/** How many straight parts stand for a curve when looking for the link at a point. */
const CURVE_PARTS = 24

const shorten = (text: string, length: number) =>
  text.length > length ? `${text.slice(0, length - 1)}…` : text

function sized({ name, columns, external, source }: Omit<DiagramTable, "width" | "height">): DiagramTable {
  const longest = (texts: string[], most: number) =>
    Math.max(0, ...texts.map((text) => Math.min(text.length, most)))
  const names = longest(columns.map((column) => column.name), MAX_NAME)
  const types = longest(columns.map((column) => column.type), MAX_TYPE)
  const row = KEY_WIDTH + (names + types + 2) * CHARACTER + PADDING
  const title = Math.min(name.length, MAX_NAME + MAX_TYPE) * CHARACTER * 1.05 + 2 * PADDING
  return {
    name,
    columns,
    external,
    source,
    width: Math.ceil(Math.max(140, row, title)),
    height: TITLE_HEIGHT + columns.length * ROW_HEIGHT + (columns.length > 0 ? 6 : 0),
  }
}

export function buildDiagram(schema: string, details: ReadonlyMap<string, ObjectDetail>): DiagramModel {
  const links: DiagramLink[] = []
  const external = new Map<string, { columns: Set<string>; source: DiagramTable["source"] }>()
  const sameColumns = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((name) => b.includes(name))

  for (const [name, { columns, constraints, indexes }] of details) {
    const primary = constraints.find(({ kind }) => kind === "primary-key")?.columns ?? []
    for (const key of constraints) {
      if (key.kind !== "foreign-key" || !key.referencedTable) continue
      const elsewhere = key.referencedSchema !== undefined && key.referencedSchema !== schema
      const target = elsewhere ? undefined : details.get(key.referencedTable)
      const toColumns = key.referencedColumns?.length
        ? key.referencedColumns
        : (target?.constraints.find(({ kind }) => kind === "primary-key")?.columns ?? [])
      const to = elsewhere ? `${key.referencedSchema}.${key.referencedTable}` : key.referencedTable
      if (!target) {
        const source = { schema: key.referencedSchema ?? schema, name: key.referencedTable }
        const known = external.get(to) ?? { columns: new Set<string>(), source }
        toColumns.forEach((column) => known.columns.add(column))
        external.set(to, known)
      }
      links.push({
        from: name,
        fromColumns: key.columns,
        to,
        toColumns,
        optional: key.columns.some(
          // SQLite says that a primary key can be empty.
          (column) => !primary.includes(column) && columns.find((c) => c.name === column)?.nullable,
        ),
        single: [
          ...constraints.filter(({ kind }) => kind === "primary-key" || kind === "unique"),
          ...indexes.filter(({ unique }) => unique),
        ].some((unique) => sameColumns(unique.columns, key.columns)),
      })
    }
  }

  const tables = [...details].map(([name, { columns, constraints }]) => {
    const inKey = (kind: "primary-key" | "foreign-key") =>
      new Set(constraints.filter((key) => key.kind === kind).flatMap((key) => key.columns))
    const primary = inKey("primary-key")
    const foreign = inKey("foreign-key")
    return sized({
      name,
      columns: columns.map((column) => ({
        name: column.name,
        type: column.type,
        key:
          column.primaryKey || primary.has(column.name)
            ? "primary"
            : foreign.has(column.name)
              ? "foreign"
              : null,
      })),
      external: false,
      source: { schema, name },
    })
  })
  for (const [name, { columns, source }] of external) {
    const needed = [...columns].map((column) => ({ name: column, type: "", key: null }))
    tables.push(sized({ name, columns: needed, external: true, source }))
  }
  return { tables, links }
}

/** A graph, with a box for each node that shows its kind and the types of the edges from it. */
export function buildGraph(
  nodes: readonly { id: string; kind: string }[],
  edges: readonly { from: string; type: string; to: string }[],
): DiagramModel {
  const types = new Map<string, Set<string>>(nodes.map(({ id }) => [id, new Set()]))
  for (const { from, type } of edges) types.get(from)!.add(type)
  return {
    tables: nodes.map(({ id, kind }) =>
      sized({
        name: id,
        columns: [
          { name: "", type: kind, key: null },
          ...[...types.get(id)!].map((type) => ({ name: type, type: "→", key: null })),
        ],
        external: false,
        source: null,
      }),
    ),
    links: edges.map(({ from, type, to }) => ({
      from,
      fromColumns: [type],
      to,
      toColumns: [],
      optional: false,
      single: false,
      arrow: true,
    })),
  }
}

/** The diagram without the columns that are in no key and that no link needs. */
export function keysOnly({ tables, links }: DiagramModel): DiagramModel {
  const needed = new Set(
    links.flatMap(({ to, toColumns }) => toColumns.map((column) => JSON.stringify([to, column]))),
  )
  return {
    tables: tables.map((table) =>
      sized({
        ...table,
        columns: table.columns.filter(
          ({ name, key }) => key !== null || needed.has(JSON.stringify([table.name, name])),
        ),
      }),
    ),
    links,
  }
}

/** The names of a table and those it is linked to. */
function namesNear(links: readonly DiagramLink[], table: string): Set<string> {
  const near = links.filter(({ from, to }) => from === table || to === table)
  return new Set([table, ...near.flatMap(({ from, to }) => [from, to])])
}

/** The diagram of one table and those it is linked to. */
export function linkedTo({ tables, links }: DiagramModel, table: string): DiagramModel {
  const near = namesNear(links, table)
  return {
    tables: tables.filter(({ name }) => near.has(name)),
    links: links.filter(({ from, to }) => near.has(from) && near.has(to)),
  }
}

export interface DiagramPlace {
  readonly table: string
  /** `null` for the table itself. */
  readonly column: string | null
}

/** The tables and then the columns whose names contain `text`. */
export function findIn({ tables }: DiagramModel, text: string): DiagramPlace[] {
  const wanted = text.trim().toLowerCase()
  if (wanted === "") return []
  const matches = (name: string) => name.toLowerCase().includes(wanted)
  return [
    ...tables.filter(({ name }) => matches(name)).map(({ name }) => ({ table: name, column: null })),
    ...tables.flatMap(({ name, columns }) =>
      columns.filter((column) => matches(column.name)).map((column) => ({ table: name, column: column.name })),
    ),
  ]
}

/** What a link joins, such as "orders.customer → customers.id". */
export function linkText({ from, fromColumns, to, toColumns }: DiagramLink): string {
  const end = (table: string, columns: readonly string[]) =>
    columns.length === 0 ? table : columns.length === 1 ? `${table}.${columns[0]}` : `${table} (${columns.join(", ")})`
  return `${end(from, fromColumns)} → ${end(to, toColumns)}`
}

/** The tables that links join, directly or through others. */
function groupsOf({ tables, links }: DiagramModel): DiagramTable[][] {
  const near = new Map<string, string[]>(tables.map(({ name }) => [name, []]))
  for (const { from, to } of links) {
    near.get(from)!.push(to)
    near.get(to)!.push(from)
  }
  const seen = new Set<string>()
  return tables.flatMap((table) => {
    if (seen.has(table.name)) return []
    const names = [table.name]
    seen.add(table.name)
    for (const name of names) {
      for (const next of near.get(name)!) {
        if (!seen.has(next)) {
          seen.add(next)
          names.push(next)
        }
      }
    }
    return [tables.filter(({ name }) => names.includes(name))]
  })
}

/** Each table's column in the layout: to the right of the tables that it refers to. */
function layersOf(group: readonly DiagramTable[], links: readonly DiagramLink[]): DiagramTable[][] {
  const parents = new Map<string, string[]>(group.map(({ name }) => [name, []]))
  for (const { from, to } of links) if (from !== to) parents.get(from)?.push(to)
  const depth = new Map<string, number>()
  const visiting = new Set<string>()
  const depthOf = (name: string): number => {
    const known = depth.get(name)
    if (known !== undefined) return known
    visiting.add(name)
    // A parent that is being visited closes a circle, so that link does not count.
    const deepest = Math.max(
      -1,
      ...parents.get(name)!.map((parent) => (visiting.has(parent) ? -1 : depthOf(parent))),
    )
    visiting.delete(name)
    depth.set(name, deepest + 1)
    return deepest + 1
  }
  const layers: DiagramTable[][] = []
  for (const table of group) (layers[depthOf(table.name)] ??= []).push(table)
  return layers.filter(Boolean)
}

/** Puts tables near the ones they link to, which avoids most crossings. */
function sortLayers(layers: DiagramTable[][], links: readonly DiagramLink[]): void {
  const near = new Map<string, string[]>()
  for (const { from, to } of links) {
    near.set(from, [...(near.get(from) ?? []), to])
    near.set(to, [...(near.get(to) ?? []), from])
  }
  for (let pass = 0; pass < 6; pass++) {
    const order = pass % 2 === 0 ? layers : [...layers].reverse()
    const place = new Map<string, number>()
    for (const layer of layers) layer.forEach(({ name }, at) => place.set(name, (at + 0.5) / layer.length))
    for (const layer of order) {
      const wish = new Map(
        layer.map(({ name }) => {
          const places = (near.get(name) ?? []).filter((other) => other !== name).map((other) => place.get(other)!)
          const average = places.reduce((sum, value) => sum + value, 0) / places.length
          return [name, places.length > 0 ? average : place.get(name)!] as const
        }),
      )
      layer.sort((a, b) => wish.get(a.name)! - wish.get(b.name)!)
      layer.forEach(({ name }, at) => place.set(name, (at + 0.5) / layer.length))
    }
  }
}

/** Places every table without overlaps: linked ones from left to right, then the rest below. */
export function layOut(model: DiagramModel): Record<string, Point> {
  const positions: Record<string, Point> = {}
  const area = model.tables.reduce(
    (sum, { width, height }) => sum + (width + LAYER_GAP) * (height + TABLE_GAP),
    0,
  )
  const tallest = Math.max(600, Math.sqrt(area) * 0.8)
  const widest = Math.max(1000, Math.sqrt(area) * 1.6)

  const blocks = groupsOf(model)
    .sort((a, b) => b.length - a.length)
    .map((group) => {
      const layers = layersOf(group, model.links)
      sortLayers(layers, model.links)
      // A tall layer takes several columns.
      const stacks = layers.flatMap((layer) => {
        const parts: DiagramTable[][] = [[]]
        let height = 0
        for (const table of layer) {
          if (height > 0 && height + table.height > tallest) {
            parts.push([])
            height = 0
          }
          parts.at(-1)!.push(table)
          height += table.height + TABLE_GAP
        }
        return parts
      })
      const heightOf = (stack: DiagramTable[]) =>
        stack.reduce((sum, { height }) => sum + height + TABLE_GAP, -TABLE_GAP)
      const height = Math.max(...stacks.map(heightOf))
      const places: [string, Point][] = []
      let x = 0
      for (const stack of stacks) {
        let y = (height - heightOf(stack)) / 2
        for (const table of stack) {
          places.push([table.name, { x, y }])
          y += table.height + TABLE_GAP
        }
        x += Math.max(...stack.map(({ width }) => width)) + LAYER_GAP
      }
      return { places, width: x - LAYER_GAP, height }
    })

  let left = 0
  let top = 0
  let rowHeight = 0
  for (const { places, width, height } of blocks) {
    if (left > 0 && left + width > widest) {
      top += rowHeight + GROUP_GAP
      left = 0
      rowHeight = 0
    }
    for (const [name, { x, y }] of places) {
      positions[name] = { x: Math.round(left + x), y: Math.round(top + y) }
    }
    left += width + GROUP_GAP
    rowHeight = Math.max(rowHeight, height)
  }
  return positions
}

const clampZoom = (zoom: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom))

/** Shows the whole diagram, but no larger than its real size. */
export function fitViewport(
  { tables }: DiagramModel,
  positions: Positions,
  size: { width: number; height: number },
): Viewport {
  if (tables.length === 0) return { x: 0, y: 0, zoom: 1 }
  const left = Math.min(...tables.map(({ name }) => positions[name]!.x))
  const top = Math.min(...tables.map(({ name }) => positions[name]!.y))
  const width = Math.max(...tables.map((table) => positions[table.name]!.x + table.width)) - left
  const height = Math.max(...tables.map((table) => positions[table.name]!.y + table.height)) - top
  const margin = 32
  const zoom = clampZoom(
    Math.min(1, (size.width - 2 * margin) / width, (size.height - 2 * margin) / height),
  )
  return {
    x: left - (size.width / zoom - width) / 2,
    y: top - (size.height / zoom - height) / 2,
    zoom,
  }
}

/** Zooms, and keeps the diagram's point under `at` where it is. */
export function zoomAt(view: Viewport, at: Point, factor: number): Viewport {
  const zoom = clampZoom(view.zoom * factor)
  return {
    x: view.x + at.x / view.zoom - at.x / zoom,
    y: view.y + at.y / view.zoom - at.y / zoom,
    zoom,
  }
}

/** Puts a point of the diagram in the middle of the pane, and zooms in where text is too small. */
export function centreOn(
  view: Viewport,
  size: { width: number; height: number },
  at: Point,
): Viewport {
  const zoom = Math.max(view.zoom, READABLE_ZOOM)
  return { x: at.x - size.width / 2 / zoom, y: at.y - size.height / 2 / zoom, zoom }
}

export const toDiagram = (view: Viewport, at: Point): Point => ({
  x: view.x + at.x / view.zoom,
  y: view.y + at.y / view.zoom,
})

/** The table at a point of the diagram. Later tables are drawn over earlier ones. */
export function tableAt({ tables }: DiagramModel, positions: Positions, at: Point): string | null {
  const found = tables.findLast(({ name, width, height }) => {
    const { x, y } = positions[name]!
    return at.x >= x && at.x <= x + width && at.y >= y && at.y <= y + height
  })
  return found?.name ?? null
}

/** The middle of a column's row, or of the title without one. */
export function anchorY(table: DiagramTable, top: number, column: string | null | undefined): number {
  const row = table.columns.findIndex(({ name }) => name === column)
  return row < 0 ? top + TITLE_HEIGHT / 2 : top + TITLE_HEIGHT + (row + 0.5) * ROW_HEIGHT + 2
}

/** A link's line: from (`x1`, `y1`) to (`x2`, `y2`), leaving each table on a side (-1 is the left). */
interface Curve {
  readonly x1: number
  readonly y1: number
  readonly x2: number
  readonly y2: number
  readonly fromSide: number
  readonly toSide: number
  readonly bend: number
}

function curveOf(
  link: DiagramLink,
  tables: ReadonlyMap<string, DiagramTable>,
  positions: Positions,
): Curve {
  const from = tables.get(link.from)!
  const to = tables.get(link.to)!
  const a = positions[link.from]!
  const b = positions[link.to]!
  const toTheLeft = b.x + to.width + 24 <= a.x
  const toTheRight = b.x >= a.x + from.width + 24
  // Tables above each other are linked around their right sides.
  const fromSide = toTheLeft ? -1 : 1
  const toSide = toTheRight ? -1 : 1
  const x1 = fromSide < 0 ? a.x : a.x + from.width
  const x2 = toSide < 0 ? b.x : b.x + to.width
  return {
    x1,
    y1: anchorY(from, a.y, link.fromColumns[0]),
    x2,
    y2: anchorY(to, b.y, link.toColumns[0]),
    fromSide,
    toSide,
    bend: Math.max(36, Math.abs(x2 - x1) * (toTheLeft || toTheRight ? 0.5 : 0.25)),
  }
}

/** The point of a curve at `t`, from 0 at its start to 1 at its end. */
function pointOn({ x1, y1, x2, y2, fromSide, toSide, bend }: Curve, t: number): Point {
  const a = (1 - t) ** 3
  const b = 3 * (1 - t) ** 2 * t
  const c = 3 * (1 - t) * t ** 2
  const d = t ** 3
  return {
    x: a * x1 + b * (x1 + fromSide * bend) + c * (x2 + toSide * bend) + d * x2,
    y: (a + b) * y1 + (c + d) * y2,
  }
}

function distanceToPart(at: Point, a: Point, b: Point): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const length = dx * dx + dy * dy
  const t = length === 0 ? 0 : Math.min(1, Math.max(0, ((at.x - a.x) * dx + (at.y - a.y) * dy) / length))
  return Math.hypot(at.x - a.x - t * dx, at.y - a.y - t * dy)
}

/** The link closest to a point of the diagram, at most `reach` away. */
export function linkAt(
  { tables, links }: DiagramModel,
  positions: Positions,
  at: Point,
  reach: number,
): DiagramLink | null {
  const byName = new Map(tables.map((table) => [table.name, table]))
  let closest: DiagramLink | null = null
  for (const link of links) {
    const curve = curveOf(link, byName, positions)
    let previous = pointOn(curve, 0)
    for (let part = 1; part <= CURVE_PARTS; part++) {
      const next = pointOn(curve, part / CURVE_PARTS)
      const distance = distanceToPart(at, previous, next)
      if (distance <= reach) {
        reach = distance
        closest = link
      }
      previous = next
    }
  }
  return closest
}

/** What stands out in the drawing. */
export interface DiagramFocus {
  readonly table: string | null
  /** A column of `table`. */
  readonly column: string | null
  readonly link: DiagramLink | null
  /** The link under the pointer, which fades nothing. */
  readonly hovered: DiagramLink | null
}

export const NO_FOCUS: DiagramFocus = { table: null, column: null, link: null, hovered: null }

/** The drawing of the part that the pane shows, in the pane's pixels. */
export function drawDiagram(
  model: DiagramModel,
  positions: Positions,
  view: Viewport,
  size: { width: number; height: number },
  focus: DiagramFocus,
  theme: ShellTheme,
): CanvasCommand[] {
  const commands: CanvasCommand[] = []
  const { zoom } = view
  const sx = (x: number) => (x - view.x) * zoom
  const sy = (y: number) => (y - view.y) * zoom
  const tables = new Map(model.tables.map((table) => [table.name, table]))
  const visible = (left: number, top: number, right: number, bottom: number) =>
    right >= 0 && bottom >= 0 && left <= size.width && top <= size.height

  const named = focus.hovered ?? focus.link
  const isLit = (link: DiagramLink) =>
    link === named || (focus.table !== null && (link.from === focus.table || link.to === focus.table))
  const clear = focus.link
    ? new Set([focus.link.from, focus.link.to])
    : focus.table !== null
      ? namesNear(model.links, focus.table)
      : null
  const faint = (colour: string) => mixColours(colour, theme.bg, FADED)
  const keep = (colour: string) => colour
  const marked = new Set<string>()
  const mark = (table: string, columns: readonly string[]) =>
    columns.forEach((column) => marked.add(JSON.stringify([table, column])))
  if (named) {
    mark(named.from, named.fromColumns)
    mark(named.to, named.toColumns)
  }
  if (focus.table !== null && focus.column !== null) mark(focus.table, [focus.column])

  // Lit links go over the others.
  for (const link of [...model.links].sort((a, b) => Number(isLit(a)) - Number(isLit(b)))) {
    const curve = curveOf(link, tables, positions)
    const { fromSide, toSide } = curve
    const x1 = sx(curve.x1)
    const x2 = sx(curve.x2)
    const y1 = sy(curve.y1)
    const y2 = sy(curve.y2)
    const bend = curve.bend * zoom
    const reach = bend + 1
    if (!visible(Math.min(x1, x2) - reach, Math.min(y1, y2), Math.max(x1, x2) + reach, Math.max(y1, y2))) continue
    const stroke = isLit(link) ? theme.accentText : clear ? faint(theme.textFaint) : theme.textFaint
    const lineWidth = isLit(link) ? 2 : 1
    const n = (value: number) => value.toFixed(1)
    commands.push({
      op: "path",
      d: `M${n(x1)} ${n(y1)}C${n(x1 + fromSide * bend)} ${n(y1)} ${n(x2 + toSide * bend)} ${n(y2)} ${n(x2)} ${n(y2)}`,
      stroke,
      lineWidth,
    })
    if (zoom < 0.3) continue
    const line = (xa: number, ya: number, xb: number, yb: number) =>
      commands.push({ op: "line", x1: xa, y1: ya, x2: xb, y2: yb, stroke, lineWidth })
    const half = 5 * zoom
    const out = 10 * zoom
    if (link.arrow) {
      line(x2 + toSide * out, y2 - half, x2, y2)
      line(x2 + toSide * out, y2 + half, x2, y2)
      continue
    }
    // The usual signs: a crow's foot for many rows, a bar for one, a circle for none.
    if (link.single) line(x1 + (fromSide * out) / 2, y1 - half, x1 + (fromSide * out) / 2, y1 + half)
    else {
      line(x1 + fromSide * out, y1, x1, y1 - half)
      line(x1 + fromSide * out, y1, x1, y1 + half)
    }
    if (link.optional) {
      commands.push({ op: "circle", cx: x2 + toSide * out, cy: y2, r: 4 * zoom, fill: theme.bg, stroke, lineWidth })
    } else line(x2 + (toSide * out) / 2, y2 - half, x2 + (toSide * out) / 2, y2 + half)
  }

  for (const table of model.tables) {
    const { x, y } = positions[table.name]!
    const left = sx(x)
    const top = sy(y)
    const width = table.width * zoom
    const height = table.height * zoom
    if (!visible(left, top, left + width, top + height)) continue
    const fontSize = FONT_SIZE * zoom
    const chosen = table.name === focus.table
    const shade = clear && !clear.has(table.name) ? faint : keep
    commands.push(
      { op: "rect", x: left, y: top, width, height, radius: 6 * zoom, fill: shade(theme.raisedBg) },
      {
        op: "rect",
        x: left,
        y: top,
        width,
        height: TITLE_HEIGHT * zoom,
        radius: 6 * zoom,
        fill: shade(table.external ? theme.hoverBg : theme.selectedBg),
      },
      {
        op: "rect",
        x: left,
        y: top,
        width,
        height,
        radius: 6 * zoom,
        stroke: chosen ? theme.accentText : shade(theme.inputBorder),
        lineWidth: chosen ? 2 : 1,
      },
    )
    // Smaller text cannot be read.
    if (fontSize < 3.5) continue
    const text = (at: number, middle: number, value: string, color: string, more = {}) =>
      commands.push({
        op: "text",
        x: at,
        y: middle,
        text: value,
        color: shade(color),
        fontSize,
        fontFamily: MONO_FONT,
        baseline: "middle",
        ...more,
      })
    text(
      left + PADDING * zoom,
      top + (TITLE_HEIGHT / 2) * zoom,
      shorten(table.name, MAX_NAME + MAX_TYPE),
      table.external ? theme.textMuted : theme.text,
      { fontWeight: 700 },
    )
    table.columns.forEach((column, at) => {
      const middle = top + (TITLE_HEIGHT + (at + 0.5) * ROW_HEIGHT + 2) * zoom
      if (middle < -ROW_HEIGHT || middle > size.height + ROW_HEIGHT) return
      if (marked.has(JSON.stringify([table.name, column.name]))) {
        const inset = 2 * zoom
        commands.push({
          op: "rect",
          x: left + inset,
          y: middle - (ROW_HEIGHT / 2) * zoom,
          width: width - 2 * inset,
          height: ROW_HEIGHT * zoom,
          radius: 3 * zoom,
          fill: mixColours(theme.accent, theme.raisedBg, 0.3),
        })
      }
      if (column.key) {
        const primary = column.key === "primary"
        text(left + 5 * zoom, middle, primary ? "PK" : "FK", primary ? theme.accentText : theme.textMuted, {
          fontSize: fontSize * 0.75,
          fontWeight: 700,
        })
      }
      text(left + KEY_WIDTH * zoom, middle, shorten(column.name, MAX_NAME), theme.text)
      text(left + width - PADDING * zoom, middle, shorten(column.type, MAX_TYPE), theme.textMuted, { align: "end" })
    })
  }
  if (named) commands.push(...linkLabel(named, curveOf(named, tables, positions), sx, sy, size, theme))
  return commands
}

/** A link's name over its middle, kept inside the pane. */
function linkLabel(
  link: DiagramLink,
  curve: Curve,
  sx: (x: number) => number,
  sy: (y: number) => number,
  size: { width: number; height: number },
  theme: ShellTheme,
): CanvasCommand[] {
  const text = linkText(link)
  const middle = pointOn(curve, 0.5)
  const width = text.length * CHARACTER + 2 * PADDING
  const height = 24
  const inside = (value: number, most: number) => Math.max(4, Math.min(value, most - 4))
  const x = inside(sx(middle.x) - width / 2, size.width - width)
  const y = inside(sy(middle.y) - height / 2, size.height - height)
  return [
    { op: "rect", x, y, width, height, radius: 5, fill: theme.raisedBg, stroke: theme.accentText, lineWidth: 1 },
    {
      op: "text",
      x: x + PADDING,
      y: y + height / 2,
      text,
      color: theme.text,
      fontSize: FONT_SIZE,
      fontFamily: MONO_FONT,
      baseline: "middle",
    },
  ]
}
