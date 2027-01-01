import type { GraphEdge, InGraph, StoreName } from "@rowhound/driver-zova"
import { buildGraph } from "../diagram/diagram"
import type { ZovaClient } from "./client"
import type { PageLoader, ToolAction } from "./page"
import { inEachStore } from "./stores"

const PAGE_SIZE = 100
/** More edges of a node than this are not listed. */
const MAX_NEIGHBOURS = 500
/** What a drawing holds before it is too crowded to read. */
const DRAWN_NODES = 200
const DRAWN_EDGES = 600

const TARGET_TYPES = [
  "none", "record", "object", "object-chunk", "vector", "entity", "fact", "concept", "external",
].map((value) => ({ value, label: value === "none" ? "Nothing" : value.replace("-", " ") }))

const NAME_HINT = "Letters, digits and . _ : -"

export const graphsPage = (client: ZovaClient): PageLoader =>
  inEachStore(client, "graph", (store) => listPage(client, store))

function listPage(client: ZovaClient, store: StoreName): PageLoader {
  return async () => ({
    title: store === null ? "Graphs" : `Graphs in ${store}`,
    notes: ["A graph has nodes, and edges that go from one node to another."],
    actions: [
      {
        id: "graph-create",
        label: "Create graph…",
        writes: true,
        fields: [{ name: "graph", label: "Name", placeholder: NAME_HINT }],
        async run({ graph }) {
          await client.write("createGraph", { store, graph: graph! })
          return graphPage(client, { store, graph: graph! })
        },
      },
    ],
    lists: [
      {
        columns: ["Graph", "Nodes", "Edges"],
        empty: "There are no graphs.",
        rows: (await client.read("graphs", { store })).map(({ name, nodes, edges }) => ({
          id: name,
          cells: [name, nodes.toLocaleString("en-US"), edges.toLocaleString("en-US")],
          open: graphPage(client, { store, graph: name }),
        })),
      },
    ],
  })
}

/** Adds a node, or changes the one that is given. */
function putNode(
  client: ZovaClient,
  place: InGraph,
  known?: { id: string; kind: string; targetType: string; targetNamespace?: string; targetRef?: string },
): ToolAction {
  return {
    id: "node-put",
    label: known ? "Change node…" : "Add node…",
    writes: true,
    note: known ? undefined : "A node that has the same id gets the new values.",
    fields: [
      ...(known ? [] : [{ name: "node", label: "Node id" }]),
      { name: "kind", label: "Kind", value: known?.kind, placeholder: NAME_HINT },
      { name: "targetType", label: "Stands for", kind: "choice", choices: TARGET_TYPES, value: known?.targetType ?? "none" },
      { name: "targetNamespace", label: "Namespace of what it stands for", optional: true, value: known?.targetNamespace },
      { name: "targetRef", label: "Reference to what it stands for", optional: true, value: known?.targetRef },
    ],
    async run({ node, kind, targetType, targetNamespace, targetRef }) {
      await client.write("putNode", {
        ...place,
        node: known?.id ?? node!,
        kind: kind!,
        targetType: targetType!,
        targetNamespace: targetNamespace || undefined,
        targetRef: targetRef || undefined,
      })
    },
  }
}

function putEdge(client: ZovaClient, place: InGraph, from?: string): ToolAction {
  return {
    id: "edge-put",
    label: "Add edge…",
    writes: true,
    fields: [
      ...(from === undefined ? [{ name: "from", label: "From the node" }] : []),
      { name: "type", label: "Type", placeholder: NAME_HINT },
      { name: "to", label: "To the node" },
    ],
    async run({ from: typed, type, to }) {
      const edge = { from: from ?? typed!, type: type!, to: to! }
      for (const node of [edge.from, edge.to]) {
        if (!(await client.read("node", { ...place, node, limit: 1 }))) {
          throw new Error(`There is no node with the id ${node}.`)
        }
      }
      await client.write("putEdge", { ...place, ...edge })
    },
  }
}

function graphPage(client: ZovaClient, place: InGraph, after?: string): PageLoader {
  return async () => {
    const info = (await client.read("graphs", { store: place.store })).find(({ name }) => name === place.graph)
    if (!info) return { title: place.graph, notes: ["This graph is no longer here."] }
    const { nodes, more } = await client.read("nodes", { ...place, after, limit: PAGE_SIZE })
    return {
      title: place.graph,
      facts: [
        ["Nodes", info.nodes.toLocaleString("en-US")],
        ["Edges", info.edges.toLocaleString("en-US")],
      ],
      actions: [
        ...(info.nodes > 0
          ? [{ id: "graph-draw", label: "Draw", run: async () => drawingPage(client, place, info) }]
          : []),
        {
          id: "node-find",
          label: "Find node…",
          fields: [{ name: "node", label: "Node id" }],
          async run({ node }) {
            if (!(await client.read("node", { ...place, node: node!, limit: 1 }))) {
              throw new Error("There is no node with this id.")
            }
            return nodePage(client, place, node!)
          },
        },
        putNode(client, place),
        ...(info.nodes > 0 ? [putEdge(client, place)] : []),
        {
          id: "graph-delete",
          label: "Delete graph…",
          kind: "danger",
          writes: true,
          confirm: () => ({
            message: `Delete the graph "${place.graph}"?`,
            detail: "Its nodes and edges are deleted too. This cannot be undone.",
            button: "Delete",
          }),
          async run() {
            await client.write("deleteGraph", place)
            return { back: `Deleted ${place.graph}` }
          },
        },
      ],
      lists: [
        {
          columns: ["Node id", "Kind"],
          widths: [2, 1],
          empty: after ? "No more nodes." : "There are no nodes.",
          rows: nodes.map(({ id, kind }) => ({ id, cells: [id, kind], open: nodePage(client, place, id) })),
          next: more ? graphPage(client, place, nodes.at(-1)!.id) : undefined,
        },
      ],
    }
  }
}

function drawingPage(client: ZovaClient, place: InGraph, info: { nodes: number; edges: number }): PageLoader {
  return async () => {
    const { nodes, edges, more } = await client.read("graph", { ...place, nodes: DRAWN_NODES, edges: DRAWN_EDGES })
    const count = (drawn: number, all: number, what: string) =>
      more ? `${drawn} of ${all.toLocaleString("en-US")} ${what}` : `${drawn} ${what}`
    return {
      title: place.graph,
      notes: more ? ["This graph is too big to draw all of it, so this is the part that was added first."] : [],
      graph: {
        model: buildGraph(nodes, edges),
        summary: `${count(nodes.length, info.nodes, "nodes")}, ${count(edges.length, info.edges, "edges")}`,
      },
    }
  }
}

function nodePage(client: ZovaClient, place: InGraph, id: string): PageLoader {
  return async () => {
    const node = await client.read("node", { ...place, node: id, limit: MAX_NEIGHBOURS })
    if (!node) return { title: id, notes: ["This node is no longer here."] }
    const { kind, targetType, targetNamespace, targetRef, outgoing, incoming } = node
    const list = (title: string, edges: typeof outgoing, edgeOf: (other: string, type: string) => GraphEdge) => ({
      title,
      columns: ["Node id", "Kind", "Type of the edge"],
      widths: [2, 1, 1],
      empty: "There are none.",
      rows: edges.map((edge, at) => ({
        id: `${at}`,
        cells: [edge.node, edge.kind, edge.type],
        open: nodePage(client, place, edge.node),
        actions: [
          {
            id: `edge-delete-${title === "Edges from it" ? "from" : "to"}-${at}`,
            label: "Delete edge…",
            kind: "danger" as const,
            writes: true,
            confirm: () => ({
              message: `Delete the edge "${edge.type}"?`,
              detail: `It goes from ${edgeOf(edge.node, edge.type).from} to ${edgeOf(edge.node, edge.type).to}. The nodes stay.`,
              button: "Delete",
            }),
            async run() {
              await client.write("deleteEdge", { ...place, ...edgeOf(edge.node, edge.type) })
            },
          },
        ],
      })),
    })
    const many = Math.max(outgoing.length, incoming.length) >= MAX_NEIGHBOURS
    return {
      title: id,
      notes: many ? [`Each list shows at most ${MAX_NEIGHBOURS} edges.`] : [],
      facts: [
        ["Graph", place.graph],
        ["Kind", kind],
        ...(targetType === "none"
          ? []
          : [["Stands for", [targetType.replace("-", " "), targetNamespace, targetRef].filter(Boolean).join(", ")] as const]),
      ],
      actions: [
        putNode(client, place, { id, kind, targetType, targetNamespace, targetRef }),
        putEdge(client, place, id),
        {
          id: "node-delete",
          label: "Delete node…",
          kind: "danger",
          writes: true,
          confirm: () => ({
            message: `Delete the node "${id}"?`,
            detail: "The edges from and to it are deleted too. This cannot be undone.",
            button: "Delete",
          }),
          async run() {
            await client.write("deleteNode", { ...place, node: id })
            return { back: `Deleted ${id}` }
          },
        },
      ],
      lists: [
        list("Edges from it", outgoing, (other, type) => ({ from: id, type, to: other })),
        list("Edges to it", incoming, (other, type) => ({ from: other, type, to: id })),
      ],
    }
  }
}
