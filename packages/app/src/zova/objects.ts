import type { StoreName } from "@rowhound/driver-zova"
import { bytesPreview, formatSize, imageKind, writePreview } from "./bytes"
import type { ZovaClient } from "./client"
import type { PageLoader, ToolPage } from "./page"
import { inEachStore } from "./stores"

const PAGE_SIZE = 100
const PREVIEW_BYTES = 64 * 1024
const IMAGE_BYTES = 20_000_000

const short = (id: string) => `${id.slice(0, 16)}…`

export const objectsPage = (client: ZovaClient): PageLoader =>
  inEachStore(client, "object", (store) => listPage(client, store))

function listPage(client: ZovaClient, store: StoreName, after?: string): PageLoader {
  return async () => {
    const { objects, more, count } = await client.read("objects", { store, after, limit: PAGE_SIZE })
    return {
      title: store === null ? "Objects" : `Objects in ${store}`,
      notes: [
        "Objects are whole files or other bytes. Zova finds an object by its id, which comes from its content, so the same content is stored once.",
      ],
      facts: [["Objects", count.toLocaleString("en-US")]],
      actions: [
        {
          id: "object-add",
          label: "Add file…",
          writes: true,
          fields: [{ name: "path", label: "File", kind: "openFile" }],
          async run({ path }) {
            const id = await client.write("importObject", { store, path: path! })
            return objectPage(client, store, id)
          },
        },
        {
          id: "object-find",
          label: "Find by id…",
          fields: [{ name: "id", label: "Object id" }],
          async run({ id }) {
            const wanted = id!.trim()
            if (!(await client.read("object", { store, id: wanted, limit: 0 }))) {
              throw new Error("There is no object with this id.")
            }
            return objectPage(client, store, wanted)
          },
        },
      ],
      lists: [
        {
          columns: ["Id", "Size", "Chunks"],
          widths: [3, 1, 1],
          empty: after ? "No more objects." : "There are no objects.",
          rows: objects.map(({ id, size, chunks }) => ({
            id,
            cells: [short(id), formatSize(size), String(chunks)],
            open: objectPage(client, store, id),
          })),
          next: more ? listPage(client, store, objects.at(-1)!.id) : undefined,
        },
      ],
    }
  }
}

function objectPage(client: ZovaClient, store: StoreName, id: string): PageLoader {
  return async () => {
    let object = await client.read("object", { store, id, limit: PREVIEW_BYTES })
    if (!object) return { title: short(id), notes: ["This object is no longer here."] }
    const kind = imageKind(object.bytes)
    const drawn = kind !== null && object.size <= IMAGE_BYTES
    if (drawn && object.size > object.bytes.length) {
      object = (await client.read("object", { store, id, limit: IMAGE_BYTES })) ?? object
    }
    const { size, chunks, bytes } = object
    const image = drawn ? writePreview(bytes, kind) : null
    const page: ToolPage = {
      title: short(id),
      facts: [
        ["Id", id],
        ["Size", formatSize(size)],
        ["Chunks", String(chunks)],
      ],
      actions: [
        {
          id: "object-save",
          label: "Save to file…",
          fields: [{ name: "path", label: "File", kind: "saveFile", value: `${id.slice(0, 16)}.${kind ?? "bin"}` }],
          async run({ path }) {
            await client.session((call) => call("exportObject", { store, id, path: path! }), { readOnly: true })
            return `Saved to ${path}`
          },
        },
        {
          id: "object-delete",
          label: "Delete…",
          kind: "danger",
          writes: true,
          confirm: () => ({
            message: `Delete this object of ${formatSize(size)}?`,
            detail: `This cannot be undone. Your own tables may still hold its id: ${id}`,
            button: "Delete",
          }),
          async run() {
            await client.write("deleteObject", { store, id })
            return { back: "Deleted the object" }
          },
        },
      ],
    }
    if (image) return { ...page, image: image.path, dispose: image.dispose }
    const rest = size > bytes.length ? ` The preview shows the first ${formatSize(bytes.length)}.` : ""
    return { ...page, text: bytesPreview(bytes), ...(rest ? { notes: [rest.trim()] } : {}) }
  }
}
