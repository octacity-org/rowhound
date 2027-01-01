import type { InCollection, StoreName } from "@rowhound/driver-zova"
import type { ZovaClient } from "./client"
import type { PageLoader, ToolAction, ToolField } from "./page"
import { inEachStore } from "./stores"

const PAGE_SIZE = 100

const METRICS = [
  { value: "cosine", label: "Cosine: the angle between them" },
  { value: "l2", label: "Euclidean: the straight distance" },
  { value: "dot", label: "Dot product" },
] as const

const ELEMENT_TYPES = [
  { value: "f32", label: "32-bit floats" },
  { value: "f16", label: "16-bit floats" },
  { value: "i8", label: "Whole numbers from -128 to 127" },
] as const

const labelOf = (choices: readonly { value: string; label: string }[], value: string) =>
  choices.find((choice) => choice.value === value)?.label ?? value

/** Reads numbers that have commas, spaces or line ends between them, and maybe brackets around. */
function readNumbers(text: string): number[] {
  const words = text.replace(/^\s*\[|\]\s*$/g, "").split(/[\s,]+/).filter(Boolean)
  return words.map((word) => {
    const value = Number(word)
    if (!Number.isFinite(value)) throw new Error(`"${word}" is not a number.`)
    return value
  })
}

/** Reads a whole number that is at least 1. */
export function readCount(text: string, label: string): number {
  const value = Number(text)
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`"${label}" must be a whole number from 1.`)
  return value
}

export const vectorsPage = (client: ZovaClient): PageLoader =>
  inEachStore(client, "vector", (store) => collectionsPage(client, store))

function collectionsPage(client: ZovaClient, store: StoreName): PageLoader {
  return async () => ({
    title: store === null ? "Vectors" : `Vectors in ${store}`,
    notes: [
      "Vectors are lists of numbers, such as the embeddings that AI models make. Each is in a collection, where Zova finds the ones nearest to another.",
    ],
    actions: [
      {
        id: "collection-create",
        label: "Create collection…",
        writes: true,
        fields: [
          { name: "collection", label: "Name" },
          { name: "dimensions", label: "Numbers in each vector", placeholder: "For example 768" },
          { name: "metric", label: "Distance", kind: "choice", choices: METRICS, value: "cosine" },
          { name: "elementType", label: "Kind of numbers", kind: "choice", choices: ELEMENT_TYPES, value: "f32" },
        ],
        async run({ collection, dimensions, metric, elementType }) {
          await client.write("createCollection", {
            store,
            collection: collection!,
            dimensions: readCount(dimensions!, "Numbers in each vector"),
            metric: metric as (typeof METRICS)[number]["value"],
            elementType: elementType as (typeof ELEMENT_TYPES)[number]["value"],
          })
        },
      },
    ],
    lists: [
      {
        columns: ["Collection", "Vectors", "Numbers in each", "Distance"],
        widths: [2, 1, 1, 2],
        empty: "There are no vector collections.",
        rows: (await client.read("collections", { store })).map(({ name, count, dimensions, metric }) => ({
          id: name,
          cells: [name, count.toLocaleString("en-US"), String(dimensions), labelOf(METRICS, metric)],
          open: collectionPage(client, { store, collection: name }),
        })),
      },
    ],
  })
}

const SEARCH_FIELDS: readonly ToolField[] = [
  { name: "limit", label: "Most results", value: "20" },
  { name: "maxDistance", label: "Greatest distance", placeholder: "Any", optional: true },
]

const putField = (value?: string): ToolField => ({
  name: "values",
  label: "Numbers",
  placeholder: "0.12, -0.5, …",
  value,
})

function collectionPage(client: ZovaClient, place: InCollection, after?: string): PageLoader {
  return async () => {
    const info = (await client.read("collections", { store: place.store })).find(({ name }) => name === place.collection)
    if (!info) return { title: place.collection, notes: ["This collection is no longer here."] }
    const { ids, more } = await client.read("vectors", { ...place, after, limit: PAGE_SIZE })
    return {
      title: place.collection,
      facts: [
        ["Vectors", info.count.toLocaleString("en-US")],
        ["Numbers in each vector", `${info.dimensions}, as ${labelOf(ELEMENT_TYPES, info.elementType)}`],
        ["Distance", labelOf(METRICS, info.metric)],
      ],
      actions: [
        {
          id: "vector-search",
          label: "Search…",
          fields: [putField(), ...SEARCH_FIELDS],
          async run({ values, ...options }) {
            return resultsPage(client, place, "the numbers", { values: readNumbers(values!) }, readSearch(options))
          },
        },
        {
          id: "vector-find",
          label: "Find by id…",
          fields: [{ name: "id", label: "Vector id" }],
          async run({ id }) {
            if ((await client.read("vector", { ...place, id: id! })) === null) {
              throw new Error("There is no vector with this id.")
            }
            return vectorPage(client, place, id!)
          },
        },
        {
          id: "vector-put",
          label: "Add vector…",
          writes: true,
          note: "A vector that has the same id gets the new numbers.",
          fields: [{ name: "id", label: "Vector id" }, putField()],
          async run({ id, values }) {
            await client.write("putVector", { ...place, id: id!, values: readNumbers(values!) })
          },
        },
        {
          id: "collection-delete",
          label: "Delete collection…",
          kind: "danger",
          writes: true,
          confirm: () => ({
            message: `Delete "${place.collection}"?`,
            detail: `Its vectors (${info.count.toLocaleString("en-US")}) are deleted too. This cannot be undone.`,
            button: "Delete",
          }),
          async run() {
            await client.write("deleteCollection", place)
            return { back: `Deleted ${place.collection}` }
          },
        },
      ],
      lists: [
        {
          columns: ["Vector id"],
          empty: after ? "No more vectors." : "There are no vectors.",
          rows: ids.map((id) => ({ id, cells: [id], open: vectorPage(client, place, id) })),
          next: more ? collectionPage(client, place, ids.at(-1)!) : undefined,
        },
      ],
    }
  }
}

function vectorPage(client: ZovaClient, place: InCollection, id: string): PageLoader {
  return async () => {
    const values = await client.read("vector", { ...place, id })
    if (!values) return { title: id, notes: ["This vector is no longer here."] }
    const text = values.join(", ")
    const actions: ToolAction[] = [
      {
        id: "vector-near",
        label: "Find nearest…",
        fields: SEARCH_FIELDS,
        run: async (options) => resultsPage(client, place, id, { near: id }, readSearch(options)),
      },
      {
        id: "vector-change",
        label: "Change numbers…",
        writes: true,
        fields: [putField(text)],
        async run({ values }) {
          await client.write("putVector", { ...place, id, values: readNumbers(values!) })
        },
      },
      {
        id: "vector-delete",
        label: "Delete…",
        kind: "danger",
        writes: true,
        confirm: () => ({ message: `Delete the vector "${id}"?`, detail: "This cannot be undone.", button: "Delete" }),
        async run() {
          await client.write("deleteVector", { ...place, id })
          return { back: `Deleted ${id}` }
        },
      },
    ]
    return { title: id, facts: [["Collection", place.collection]], actions, text }
  }
}

function readSearch({ limit, maxDistance }: Record<string, string>) {
  const distance = maxDistance?.trim() ? Number(maxDistance) : null
  if (Number.isNaN(distance)) throw new Error(`"${maxDistance}" is not a number.`)
  return { limit: Math.min(readCount(limit!, "Most results"), 1000), maxDistance: distance }
}

function resultsPage(
  client: ZovaClient,
  place: InCollection,
  what: string,
  wanted: { values: number[] } | { near: string },
  options: { limit: number; maxDistance: number | null },
): PageLoader {
  return async () => ({
    title: `Nearest to ${what}`,
    facts: [["Collection", place.collection]],
    lists: [
      {
        columns: ["Vector id", "Distance"],
        empty: "There are no vectors this near.",
        rows: (await client.read("searchVectors", { ...place, ...wanted, ...options })).map(({ id, distance }) => ({
          id,
          cells: [id, String(Number(distance.toPrecision(6)))],
          open: vectorPage(client, place, id),
        })),
      },
    ],
  })
}
