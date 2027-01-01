import type { TrackedTable } from "@rowhound/driver-zova"
import { formatSize, showBytes } from "./bytes"
import { errorText, type ZovaClient } from "./client"
import { readCount, type PageLoader, type ToolAction, type ToolField } from "./page"

const PAGE_SIZE = 100
const MEGABYTE = 1_000_000

const limitFields = (keys = 100_000, bytes = 64 * MEGABYTE): ToolField[] => [
  { name: "keys", label: "Most changed rows to keep", value: String(keys) },
  { name: "megabytes", label: "Most megabytes to keep", value: String(Math.max(1, Math.round(bytes / MEGABYTE))) },
]
const readLimits = ({ keys, megabytes }: Record<string, string>) => ({
  keys: readCount(keys!, "Most changed rows to keep"),
  bytes: readCount(megabytes!, "Most megabytes to keep") * MEGABYTE,
})
const LIMITS_NOTE =
  "Zova keeps changes until every consumer has acknowledged them. Past these limits it drops the oldest ones, and a consumer that still needs them has to start over."

const number = (value: number) => value.toLocaleString("en-US")

const EXPIRY: Record<string, string> = {
  key_budget: "Too many changed rows were kept",
  byte_budget: "Too many megabytes were kept",
  lag_limit: "It was too many changes behind",
  lease: "It acknowledged nothing for too long",
}

/** Why a consumer cannot go on, or "" if it can. */
function trouble({ expiry, stale }: TrackedTable["consumers"][number]): string {
  if (expiry) return `Has to start over. ${EXPIRY[expiry] ?? expiry}.`
  return stale ? "Has to start over" : ""
}

export function trackingPage(client: ZovaClient): PageLoader {
  return async () => {
    const { tracked, untracked } = await client.read("trackedTables", {})
    return {
      title: "Change tracking",
      notes: [
        "Zova can note which rows of a table change, for programs that copy or follow the table. Each such program is called a consumer.",
      ],
      actions:
        untracked.length === 0
          ? []
          : [
              {
                id: "table-track",
                label: "Track table…",
                writes: true,
                note: LIMITS_NOTE,
                fields: [
                  {
                    name: "table",
                    label: "Table",
                    kind: "choice",
                    choices: untracked.map((name) => ({ value: name, label: name })),
                    value: untracked[0],
                  },
                  ...limitFields(),
                ],
                async run({ table, ...limits }) {
                  await client.write("trackTable", { table: table!, ...readLimits(limits) })
                },
              },
            ],
      lists: [
        {
          columns: ["Table", "Changed rows kept", "Changes so far", "Consumers"],
          widths: [2, 1, 1, 2],
          empty: "No table is tracked.",
          rows: tracked.map(({ name, dropped, rowsRetained, head, consumers }) => ({
            id: name,
            cells: [
              dropped ? `${name} (deleted)` : name,
              number(rowsRetained),
              number(head),
              consumers.map(({ name }) => name).join(", ") || "None",
            ],
            open: tablePage(client, name),
          })),
        },
      ],
    }
  }
}

function consumerAction(client: ZovaClient, table: string, known?: string): ToolAction {
  return {
    id: known === undefined ? "consumer-add" : "consumer-restart",
    label: known === undefined ? "Add consumer…" : "Start over…",
    writes: true,
    note: "It starts at the newest change, so the program has to copy the table as it is now.",
    fields: [
      ...(known === undefined ? [{ name: "consumer", label: "Name" }] : []),
      { name: "lagLimit", label: "Most changes behind", placeholder: "No limit", optional: true },
      { name: "minutes", label: "Most minutes without acknowledging", placeholder: "No limit", optional: true },
    ],
    async run({ consumer, lagLimit, minutes }) {
      await client.write("addConsumer", {
        table,
        consumer: known ?? consumer!,
        ...(lagLimit ? { lagLimit: readCount(lagLimit, "Most changes behind") } : {}),
        ...(minutes ? { leaseMs: readCount(minutes, "Most minutes without acknowledging") * 60_000 } : {}),
      })
    },
  }
}

const findTable = async (client: ZovaClient, name: string) =>
  (await client.read("trackedTables", {})).tracked.find((table) => table.name === name)

function tablePage(client: ZovaClient, name: string): PageLoader {
  return async () => {
    const table = await findTable(client, name)
    if (!table) return { title: name, notes: ["This table is no longer tracked."] }
    const { budgets, consumers, dropped } = table
    const changes: ToolAction[] = [
      consumerAction(client, name),
      {
        id: "tracking-limits",
        label: "Change limits…",
        writes: true,
        note: LIMITS_NOTE,
        fields: limitFields(budgets.keys, budgets.bytes),
        async run(values) {
          await client.write("setTrackingLimits", { table: name, ...readLimits(values) })
        },
      },
      {
        id: "tracking-clean",
        label: "Clean up",
        writes: true,
        async run() {
          await client.write("cleanUpTracking", { table: name })
          return "Deleted the changes that no consumer needs"
        },
      },
      {
        id: "tracking-reset",
        label: "Reset…",
        kind: "danger",
        writes: true,
        confirm: () => ({
          message: `Delete the changes that were kept of "${name}"?`,
          detail: "The table itself stays as it is. Every consumer has to start over.",
          button: "Reset",
        }),
        async run() {
          await client.write("resetTracking", { table: name })
        },
      },
    ]
    return {
      title: name,
      warnings: [
        ...(dropped ? ["The table was deleted. Stop tracking it to free the room that its changes take."] : []),
        ...(table.refused > 0
          ? [`Zova refused ${number(table.refused)} changes of this table, because more was kept than the limits allow. Clean up, or raise the limits.`]
          : []),
      ],
      facts: [
        ["Changes so far", number(table.head)],
        ["Kept", `${number(table.rowsRetained)} changed rows, ${formatSize(table.bytesRetained)}`],
        ["Limits", `${number(budgets.keys)} changed rows, ${formatSize(budgets.bytes)}`],
      ],
      actions: [
        ...(dropped ? [] : changes),
        {
          id: "table-untrack",
          label: "Stop tracking…",
          kind: "danger",
          writes: true,
          confirm: () => ({
            message: `Stop tracking "${name}"?`,
            detail: "The changes that were kept and the table's consumers are deleted. The table itself stays as it is.",
            button: "Stop tracking",
          }),
          async run() {
            await client.write("untrackTable", { table: name })
            return { back: `Stopped tracking ${name}` }
          },
        },
      ],
      lists: [
        {
          columns: ["Consumer", "Acknowledged up to", "Changes behind", "State"],
          widths: [2, 1, 1, 3],
          empty: "There are no consumers.",
          rows: consumers.map((consumer) => ({
            id: consumer.name,
            cells: [consumer.name, number(consumer.revision), number(consumer.lag), trouble(consumer)],
            open: dropped ? undefined : consumerPage(client, name, consumer.name),
          })),
        },
      ],
    }
  }
}

function consumerPage(client: ZovaClient, table: string, consumer: string, after?: string): PageLoader {
  return async () => {
    const status = (await findTable(client, table))?.consumers.find(({ name }) => name === consumer)
    if (!status) return { title: consumer, notes: ["This consumer is no longer here."] }
    const stuck = trouble(status)
    let reason = stuck
    const changes = stuck
      ? null
      : await client.read("changes", { table, consumer, after, limit: PAGE_SIZE }).catch((error) => {
          reason = errorText(error)
          return null
        })
    const show = (value: bigint | number | string | Uint8Array | null) =>
      value === null ? "NULL" : value instanceof Uint8Array ? showBytes(value) : String(value)
    const entries = changes?.entries ?? []
    return {
      title: `${consumer} of ${table}`,
      notes: ["A row that changed several times is here once, as it is now."],
      warnings: reason ? [reason] : [],
      facts: [
        ["Acknowledged up to", number(status.revision)],
        ["Changes behind", number(status.lag)],
      ],
      actions: [
        ...(changes && entries.length > 0
          ? [
              {
                id: "changes-acknowledge",
                label: "Acknowledge these…",
                writes: true,
                confirm: () => ({
                  message: `Acknowledge the changes up to ${number(changes.upTo)}?`,
                  detail: `The program that uses "${consumer}" does not get them any more, unless it has read them already.`,
                  button: "Acknowledge",
                }),
                async run() {
                  await client.write("acknowledge", { table, consumer, revision: changes.upTo })
                  const message = `Acknowledged the changes up to ${number(changes.upTo)}`
                  // A later page starts after changes that are acknowledged now.
                  return after === undefined ? message : { back: message }
                },
              },
            ]
          : []),
        consumerAction(client, table, consumer),
        {
          id: "consumer-remove",
          label: "Remove…",
          kind: "danger",
          writes: true,
          confirm: () => ({
            message: `Remove the consumer "${consumer}"?`,
            detail: "The program that uses it can no longer read the table's changes.",
            button: "Remove",
          }),
          async run() {
            await client.write("removeConsumer", { table, consumer })
            return { back: `Removed ${consumer}` }
          },
        },
      ],
      lists: changes
        ? [
            {
              columns: ["Number", "Change", "Key", "Row"],
              widths: [1, 2, 2, 6],
              empty: after ? "No more changes." : "There are no changes that it has not acknowledged.",
              rows: entries.map(({ revision, key, row, deleted }, at) => ({
                id: `${at}`,
                cells: [
                  number(revision),
                  deleted ? "Deleted" : "Added or changed",
                  key.map(show).join(", "),
                  row?.map((value, index) => `${changes.columns[index]}: ${show(value)}`).join(", ") ?? "",
                ],
              })),
              next: changes.more ? consumerPage(client, table, consumer, changes.cursor) : undefined,
            },
          ]
        : [],
    }
  }
}
