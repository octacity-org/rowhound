import { bytesPreview, FORMAT, formatSize, readBytes, showBytes, toHex } from "./bytes"
import type { ZovaClient } from "./client"
import type { PageLoader, ToolAction } from "./page"

const PAGE_SIZE = 100
const PREVIEW_BYTES = 64 * 1024

/** Puts a value under a key. Fields that the page knows already are left out. */
function putAction(client: ZovaClient, known: { namespace?: string; key?: string }, value?: Uint8Array): ToolAction {
  // Bytes that are no text can only be changed as hexadecimal digits.
  const shown = value && showBytes(value) === bytesPreview(value) ? { text: bytesPreview(value) } : null
  return {
    id: "value-put",
    label: known.key === undefined ? "Add entry…" : "Change value…",
    writes: true,
    note: known.key === undefined ? "An entry that has the same key gets the new value." : undefined,
    fields: [
      ...(known.namespace === undefined ? [{ name: "namespace", label: "Namespace" }] : []),
      ...(known.key === undefined ? [{ name: "key", label: "Key", optional: true }] : []),
      {
        name: "value",
        label: "Value",
        optional: true,
        value: value ? (shown?.text ?? toHex(value)) : "",
      },
      { ...FORMAT, value: value && !shown && value.length > 0 ? "hex" : "text" },
    ],
    async run(values) {
      await client.write("putValue", {
        namespace: known.namespace ?? readBytes(values, "namespace"),
        key: known.key ?? readBytes(values, "key"),
        value: readBytes(values, "value"),
      })
    },
  }
}

export function keyValuePage(client: ZovaClient): PageLoader {
  return async () => ({
    title: "Key-value data",
    notes: ["Values that programs look up by a key. Each key is in a namespace."],
    actions: [putAction(client, {})],
    lists: [
      {
        columns: ["Namespace", "Entries", "Size of values"],
        empty: "There is no key-value data.",
        rows: (await client.read("namespaces", {})).map(({ namespace, entries, bytes }) => ({
          id: toHex(namespace),
          cells: [showBytes(namespace), entries.toLocaleString("en-US"), formatSize(bytes)],
          open: namespacePage(client, namespace),
        })),
      },
    ],
  })
}

function namespacePage(
  client: ZovaClient,
  bytes: Uint8Array,
  options: { prefix?: string; after?: string } = {},
): PageLoader {
  const namespace = toHex(bytes)
  const name = showBytes(bytes)
  return async () => {
    const { entries, more } = await client.read("entries", { namespace, ...options, limit: PAGE_SIZE })
    return {
      title: name,
      notes: options.prefix ? [`Keys that start with ${showBytes(Buffer.from(options.prefix, "hex"))}`] : [],
      actions: [
        putAction(client, { namespace }),
        {
          id: "entries-find",
          label: "Find keys…",
          fields: [{ name: "prefix", label: "Start of the key" }, FORMAT],
          run: async (values) => namespacePage(client, bytes, { prefix: readBytes(values, "prefix") }),
        },
        {
          id: "namespace-clear",
          label: "Delete all entries…",
          kind: "danger",
          writes: true,
          confirm: () => ({
            message: `Delete all entries in "${name}"?`,
            detail: "This cannot be undone.",
            button: "Delete all",
          }),
          async run() {
            await client.write("clearNamespace", { namespace })
            return { back: `Deleted the entries in ${name}` }
          },
        },
      ],
      lists: [
        {
          columns: ["Key", "Value", "Size"],
          widths: [2, 3, 1],
          empty: options.after ? "No more entries." : "There are no entries.",
          rows: entries.map(({ key, size, start }) => ({
            id: toHex(key),
            cells: [showBytes(key), showBytes(start), formatSize(size)],
            open: entryPage(client, bytes, key),
          })),
          next: more ? namespacePage(client, bytes, { ...options, after: toHex(entries.at(-1)!.key) }) : undefined,
        },
      ],
    }
  }
}

function entryPage(client: ZovaClient, namespaceBytes: Uint8Array, keyBytes: Uint8Array): PageLoader {
  const namespace = toHex(namespaceBytes)
  const key = toHex(keyBytes)
  return async () => {
    const title = showBytes(keyBytes)
    const value = await client.read("value", { namespace, key, limit: PREVIEW_BYTES })
    if (!value) return { title, notes: ["This entry is no longer here."] }
    const whole = value.bytes.length === value.size
    return {
      title,
      notes: whole ? [] : [`The preview shows the first ${formatSize(value.bytes.length)}.`],
      facts: [
        ["Namespace", showBytes(namespaceBytes)],
        ["Size of the value", formatSize(value.size)],
      ],
      actions: [
        putAction(client, { namespace, key }, whole ? value.bytes : undefined),
        {
          id: "value-delete",
          label: "Delete…",
          kind: "danger",
          writes: true,
          confirm: () => ({ message: `Delete "${title}"?`, detail: "This cannot be undone.", button: "Delete" }),
          async run() {
            await client.write("deleteValue", { namespace, key })
            return { back: `Deleted ${title}` }
          },
        },
      ],
      text: value.size > 0 ? bytesPreview(value.bytes) : "",
    }
  }
}
