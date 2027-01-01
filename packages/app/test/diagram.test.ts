import { describe, expect, test } from "bun:test"
import type { ObjectConstraint, ObjectDetail } from "@rowhound/driver-api"
import {
  buildDiagram,
  buildGraph,
  drawDiagram,
  centreOn,
  findIn,
  fitViewport,
  keysOnly,
  layOut,
  linkAt,
  linkedTo,
  linkText,
  NO_FOCUS,
  tableAt,
  toDiagram,
  zoomAt,
  type DiagramModel,
} from "../src/diagram/diagram"
import { getShellTheme } from "../src/shell/theme"

/** Columns as "name" or "name?" for one that can be empty. The first is the primary key. */
function table(columns: string[], links: Partial<ObjectConstraint>[] = []): ObjectDetail {
  const names = columns.map((name) => name.replace("?", ""))
  return {
    columns: columns.map((name, at) => ({
      name: names[at]!,
      type: "integer",
      nullable: name.endsWith("?"),
      ...(at === 0 ? { primaryKey: true } : {}),
    })),
    indexes: [],
    constraints: [
      { name: "pk", kind: "primary-key", columns: [names[0]!] },
      ...links.map((link) => ({ name: "fk", kind: "foreign-key" as const, columns: [], ...link })),
    ],
  }
}
const link = (column: string, referencedTable: string, more = {}) => ({
  columns: [column],
  referencedTable,
  ...more,
})
const shop = buildDiagram(
  "public",
  new Map([
    ["orders", table(["id", "customer", "place?"], [link("customer", "customers"), link("place", "places", { referencedSchema: "geo", referencedColumns: ["code"] })])],
    ["customers", table(["id", "friend?"], [link("friend", "customers")])],
    // SQLite says that a primary key can be empty.
    ["profiles", table(["customer?"], [link("customer", "customers", { referencedColumns: ["id"] })])],
    ["logs", table(["id"])],
  ]),
)

function overlaps(model: DiagramModel, positions = layOut(model)): boolean {
  const boxes = model.tables.map((box) => ({ ...box, ...positions[box.name]! }))
  return boxes.some((a, at) =>
    boxes.slice(at + 1).some(
      (b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height,
    ),
  )
}

describe("diagram", () => {
  test("finds the links and what they allow", () => {
    expect(shop.links).toEqual([
      { from: "orders", fromColumns: ["customer"], to: "customers", toColumns: ["id"], optional: false, single: false },
      { from: "orders", fromColumns: ["place"], to: "geo.places", toColumns: ["code"], optional: true, single: false },
      { from: "customers", fromColumns: ["friend"], to: "customers", toColumns: ["id"], optional: true, single: false },
      { from: "profiles", fromColumns: ["customer"], to: "customers", toColumns: ["id"], optional: false, single: true },
    ])
    expect(shop.tables.map(({ name, external }) => [name, external])).toEqual([
      ["orders", false], ["customers", false], ["profiles", false], ["logs", false], ["geo.places", true],
    ])
    expect(shop.tables[0]!.columns.map(({ key }) => key)).toEqual(["primary", "foreign", "foreign"])
  })

  test("places a table to the right of the ones it refers to, without overlaps", () => {
    const positions = layOut(shop)
    expect(positions.orders!.x).toBeGreaterThan(positions.customers!.x)
    expect(positions.orders!.x).toBeGreaterThan(positions["geo.places"]!.x)
    expect(overlaps(shop, positions)).toBe(false)
  })

  test("lays out circles and hundreds of tables", () => {
    const circle = new Map([
      ["a", table(["id", "b"], [link("b", "b")])],
      ["b", table(["id", "a"], [link("a", "a")])],
    ])
    expect(overlaps(buildDiagram("s", circle))).toBe(false)
    const many = new Map(
      Array.from({ length: 400 }, (_, at) => [
        `t${at}`,
        table(["id", ...Array.from({ length: at % 30 }, (_, n) => `c${n}`), "p"], at % 3 ? [link("p", `t${Math.floor(at / 4)}`)] : []),
      ]),
    )
    const model = buildDiagram("s", many)
    const started = performance.now()
    expect(overlaps(model)).toBe(false)
    expect(performance.now() - started).toBeLessThan(2000)
  })

  test("fits, zooms around a point and finds the table there", () => {
    const positions = layOut(shop)
    const size = { width: 500, height: 300 }
    const view = fitViewport(shop, positions, size)
    for (const { name, width, height } of shop.tables) {
      const { x, y } = positions[name]!
      expect((x - view.x) * view.zoom).toBeGreaterThanOrEqual(0)
      expect((x + width - view.x) * view.zoom).toBeLessThanOrEqual(size.width)
      expect((y + height - view.y) * view.zoom).toBeLessThanOrEqual(size.height)
    }
    const at = { x: 120, y: 80 }
    const closer = zoomAt(view, at, 1.5)
    expect(closer.zoom).toBeCloseTo(view.zoom * 1.5)
    expect(toDiagram(closer, at).x).toBeCloseTo(toDiagram(view, at).x)
    expect(zoomAt(view, at, 1000).zoom).toBe(2)
    expect(tableAt(shop, positions, { x: positions.logs!.x + 5, y: positions.logs!.y + 5 })).toBe("logs")
    expect(tableAt(shop, positions, { x: -500, y: -500 })).toBeNull()
  })

  test("draws only what the pane shows", () => {
    const positions = layOut(shop)
    const size = { width: 900, height: 600 }
    const theme = getShellTheme("dark")
    const all = drawDiagram(shop, positions, fitViewport(shop, positions, size), size, { ...NO_FOCUS, table: "orders" }, theme)
    const texts = all.flatMap((command) => (command.op === "text" ? [command.text] : []))
    expect(texts).toContain("geo.places")
    expect(texts).toContain("friend")
    expect(all.filter(({ op }) => op === "path")).toHaveLength(4)
    expect(JSON.stringify(all)).not.toContain("NaN")
    expect(all.filter((command) => command.op === "text" && command.text === "PK")).toHaveLength(4)
    expect(drawDiagram(shop, positions, { x: 1e5, y: 1e5, zoom: 1 }, size, NO_FOCUS, theme)).toEqual([])
  })
})

describe("exploring", () => {
  const positions = layOut(shop)
  const size = { width: 1200, height: 800 }
  const theme = getShellTheme("dark")
  const view = fitViewport(shop, positions, size)
  const draw = (focus: Partial<typeof NO_FOCUS>) =>
    drawDiagram(shop, positions, view, size, { ...NO_FOCUS, ...focus }, theme)
  const colourOf = (commands: ReturnType<typeof draw>, text: string) => {
    const found = commands.find((command) => command.op === "text" && command.text === text)
    return found?.op === "text" ? found.color : undefined
  }

  test("fades the tables that the chosen one is not linked to", () => {
    expect(colourOf(draw({}), "logs")).toBe(theme.text)
    const chosen = draw({ table: "orders" })
    expect(colourOf(chosen, "orders")).toBe(theme.text)
    expect(colourOf(chosen, "customers")).toBe(theme.text)
    expect(colourOf(chosen, "logs")).not.toBe(theme.text)
    expect(colourOf(chosen, "profiles")).not.toBe(theme.text)
  })

  test("finds the link at a point, and shows what it joins", () => {
    const link = shop.links[0]!
    const y = positions.orders!.y + 28 + 1.5 * 20 + 2
    expect(linkAt(shop, positions, { x: positions.orders!.x - 2, y }, 6)).toBe(link)
    expect(linkAt(shop, positions, { x: positions.orders!.x - 2, y: y + 400 }, 6)).toBeNull()
    expect(linkText(link)).toBe("orders.customer → customers.id")
    expect(linkText({ ...link, fromColumns: ["a", "b"], toColumns: [] })).toBe("orders (a, b) → customers")
    expect(colourOf(draw({ hovered: link }), "orders.customer → customers.id")).toBe(theme.text)
    // Pointing at a link fades nothing; choosing it does.
    expect(colourOf(draw({ hovered: link }), "logs")).toBe(theme.text)
    expect(colourOf(draw({ link }), "logs")).not.toBe(theme.text)
  })

  test("finds tables before columns, whatever their case", () => {
    expect(findIn(shop, " CUSTOMER ")).toEqual([
      { table: "customers", column: null },
      { table: "orders", column: "customer" },
      { table: "profiles", column: "customer" },
    ])
    expect(findIn(shop, " ")).toEqual([])
  })

  test("shows a place in the middle, large enough to read", () => {
    const centred = centreOn({ x: 0, y: 0, zoom: 0.2 }, size, { x: 500, y: 300 })
    expect(toDiagram(centred, { x: 600, y: 400 })).toEqual({ x: 500, y: 300 })
    expect(centred.zoom).toBe(0.8)
    expect(centreOn({ x: 0, y: 0, zoom: 1.5 }, size, { x: 0, y: 0 }).zoom).toBe(1.5)
  })

  test("leaves out the tables that one is not linked to", () => {
    const near = linkedTo(shop, "orders")
    expect(near.tables.map(({ name }) => name)).toEqual(["orders", "customers", "geo.places"])
    expect(near.links).toHaveLength(3)
  })

  test("leaves out the columns that no link or key needs", () => {
    const model = buildDiagram(
      "s",
      new Map([
        ["a", table(["id", "code", "note"])],
        ["b", table(["id", "a", "note"], [link("a", "a", { referencedColumns: ["code"] })])],
      ]),
    )
    const keys = keysOnly(model)
    expect(keys.tables.map(({ columns }) => columns.map(({ name }) => name))).toEqual([["id", "code"], ["id", "a"]])
    expect(keys.tables[0]!.height).toBeLessThan(model.tables[0]!.height)
    expect(keys.links).toEqual(model.links)
  })

  test("knows each table's own schema and name", () => {
    expect(shop.tables.map(({ source }) => source)).toContainEqual({ schema: "geo", name: "places" })
    expect(shop.tables[0]!.source).toEqual({ schema: "public", name: "orders" })
  })
})

test("draws a graph with arrows from the types of its edges", () => {
  const nodes = [{ id: "ada", kind: "person" }, { id: "bo", kind: "knows" }]
  const graph = buildGraph(nodes, [
    { from: "ada", type: "knows", to: "bo" },
    { from: "bo", type: "knows", to: "bo" },
  ])
  const size = { width: 800, height: 600 }
  const positions = layOut(graph)
  const drawn = drawDiagram(graph, positions, fitViewport(graph, positions, size), size, NO_FOCUS, getShellTheme("dark"))
  const count = (op: string) => drawn.filter((command) => command.op === op).length
  // An arrowhead has two lines, and there are no signs for numbers of rows.
  expect([count("path"), count("line"), count("circle")]).toEqual([2, 4, 0])
  const texts = drawn.flatMap((command) => (command.op === "text" ? [command.text] : []))
  for (const text of ["ada", "person", "bo", "knows"]) expect(texts).toContain(text)
})
