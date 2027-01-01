import type { StoreName } from "@rowhound/driver-zova"
import type { ZovaClient } from "./client"
import type { PageLoader, ToolAction, ToolField } from "./page"

export const ROLE_NAMES = { object: "Objects", vector: "Vectors", graph: "Graphs" } as const
type Role = keyof typeof ROLE_NAMES

/** A file dialog does not add the ending that Zova wants. */
export const zovaFile = (path: string) => (path.endsWith(".zova") ? path : `${path}.zova`)

const roleField = (roles: readonly Role[]): ToolField => ({
  name: "role",
  label: "Kind of data",
  kind: "choice",
  choices: roles.map((value) => ({ value, label: ROLE_NAMES[value] })),
  value: roles[0],
})
const NAME: ToolField = {
  name: "name",
  label: "Name, for when there are several stores of a kind",
  value: "default",
}

const count = (amount: bigint, one: string, many = `${one}s`) =>
  amount === 0n ? [] : [`${amount.toLocaleString("en-US")} ${amount === 1n ? one : many}`]

/** The page of a kind of data, or a list of its stores first if there are several. */
export function inEachStore(client: ZovaClient, role: Role, page: (store: StoreName) => PageLoader): PageLoader {
  return async () => {
    const stores = (await client.read("stores", {})).stores.filter((store) => store.role === role)
    if (stores.length < 2) return page(stores[0]?.name ?? null)()
    return {
      title: ROLE_NAMES[role],
      lists: [
        {
          columns: ["Store", "File"],
          widths: [1, 4],
          empty: "",
          rows: stores.map(({ name, path }) => ({ id: name, cells: [name, path], open: page(name) })),
        },
      ],
    }
  }
}

export function storesPage(client: ZovaClient): PageLoader {
  return async () => {
    const { stores, inMain } = await client.read("stores", {})
    const roles = Object.keys(ROLE_NAMES) as Role[]
    const actions: ToolAction[] = [
      {
        id: "store-create",
        label: "New store file…",
        writes: true,
        fields: [roleField(roles), { name: "path", label: "File", kind: "saveFile", value: "store.zova" }, NAME],
        async run({ role, path, name }) {
          await client.write("createStore", { role: role as Role, path: zovaFile(path!), name })
        },
      },
      {
        id: "store-attach",
        label: "Attach store file…",
        writes: true,
        fields: [roleField(roles), { name: "path", label: "File", kind: "openFile" }, NAME],
        async run({ role, path, name }) {
          await client.write("attachStore", { role: role as Role, path: path!, name })
        },
      },
    ]
    if (inMain.length > 0) {
      actions.unshift({
        id: "store-split",
        label: "Move data to a file…",
        writes: true,
        note: "Moves all data of one kind out of the main file and into a new store file.",
        fields: [roleField(inMain), { name: "path", label: "New file", kind: "saveFile", value: "store.zova" }, NAME],
        async run({ role, path, name }) {
          const moved = await client.write("splitStore", { role: role as Role, path: zovaFile(path!), name })
          const parts = [
            ...count(moved.objects, "object"),
            ...count(moved.vectorCollections, "vector collection"),
            ...count(moved.vectors, "vector"),
            ...count(moved.graphs, "graph"),
            ...count(moved.nodes, "node"),
            ...count(moved.edges, "edge"),
          ]
          return `Moved ${parts.join(", ") || "nothing"}`
        },
      })
    }
    return {
      title: "Store files",
      notes: [
        "Objects, vectors and graphs can be in files of their own instead of the main file. Zova needs all of a database's files to open it, so keep them together and back them up together.",
        ...(inMain.length > 0
          ? [`In the main file now: ${inMain.map((role) => ROLE_NAMES[role].toLowerCase()).join(", ")}.`]
          : []),
      ],
      actions,
      lists: [
        {
          columns: ["Kind", "Name", "Name in SQL", "File"],
          widths: [1, 1, 2, 5],
          empty: "This database has no store files.",
          rows: stores.map(({ role, name, schema, path, missing }) => ({
            id: `${role}-${name}`,
            cells: [ROLE_NAMES[role], name, schema, missing ? `${path} (not found)` : path],
            actions: [
              {
                id: `store-detach-${role}-${name}`,
                label: "Detach…",
                kind: "danger",
                writes: true,
                confirm: () => ({
                  message: `Detach the store "${name}" (${ROLE_NAMES[role].toLowerCase()})?`,
                  detail: `The database no longer has the data in it. The file stays where it is, and you can attach it again: ${path}\n\nRowhound reconnects this database's tabs, which closes their results and removes their temporary tables.`,
                  button: "Detach",
                }),
                run: () => client.alone("detachStore", { role, name }),
              },
            ],
          })),
        },
      ],
    }
  }
}
