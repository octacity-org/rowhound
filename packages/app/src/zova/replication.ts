import { join } from "node:path"
import type { ZovaCall } from "@rowhound/driver-zova"
import { formatSize } from "./bytes"
import type { ZovaClient } from "./client"
import { readCount, type ActionControl, type PageLoader, type ToolAction, type ToolField } from "./page"
import { zovaFile } from "./stores"

const MEGABYTE = 1_000_000
/** How long it works before it tells how far it is. */
const SLICE_MS = 200

const POLICIES = {
  invalidate: "Give up the history, and go on writing",
  retain: "Keep everything, however large it gets",
  backpressure: "Refuse changes until there is room",
} as const
type Policy = keyof typeof POLICIES

const OPTION_FIELDS: ToolField[] = [
  {
    name: "policy",
    label: "When a limit is reached",
    kind: "choice",
    choices: Object.entries(POLICIES).map(([value, label]) => ({ value, label })),
    value: "invalidate",
  },
  { name: "copyLag", label: "Most megabytes not yet in the history", placeholder: "1 GB", optional: true },
  { name: "retention", label: "Most megabytes kept for standbys", placeholder: "4 GB", optional: true },
]
const OPTIONS_NOTE =
  'If the history is given up, every standby has to be created again. "Refuse changes" makes every change to the database fail while nothing updates the history or the standbys.'

const readOptions = ({ policy, copyLag, retention }: Record<string, string>) => ({
  policy: policy as Policy,
  ...(copyLag ? { copyLagLimitBytes: readCount(copyLag, OPTION_FIELDS[1]!.label) * MEGABYTE } : {}),
  ...(retention ? { retentionLimitBytes: readCount(retention, OPTION_FIELDS[2]!.label) * MEGABYTE } : {}),
})

const RECONNECTS =
  "Rowhound reconnects this database's tabs, which closes their results and removes their temporary tables."

const REASONS: Record<string, string> = {
  copy_lag: "more was waiting to be copied than the limit allows",
  retention: "more was kept than the limit allows",
  discontinuity: "a file of the database was changed without Zova",
  manual: "a new history was started",
}

const number = (value: number) => value.toLocaleString("en-US")
const NAME: ToolField = { name: "name", label: "Name of the standby", value: "standby" }

const promote = (run: (path: string) => Promise<void>, own?: string): ToolAction => ({
  id: "standby-promote",
  label: own === undefined ? "Promote standby…" : "Promote…",
  kind: "danger",
  ...(own === undefined ? { fields: [{ name: "path", label: "Standby file", kind: "openFile" as const }] } : {}),
  confirm: () => ({
    message: "Make the standby an ordinary database?",
    detail: `It no longer follows the other database, and can be changed. This cannot be undone. Make sure that nothing writes to the other database any more, or the two will differ.${own === undefined ? "" : `\n\n${RECONNECTS}`}`,
    button: "Promote",
  }),
  async run({ path }) {
    await run(own ?? path!)
    return own === undefined
      ? "The standby is an ordinary database now."
      : 'This is an ordinary database now. To change it, turn off "Open file read-only" in its connection.'
  },
})

/** Runs `work` on a session of its own, and stops its producer and lets go of its standby afterwards. */
function replicating(client: ZovaClient, work: (call: ZovaCall, signal: AbortSignal) => Promise<string>) {
  return client.session(async (call, signal) => {
    try {
      return await work(call, signal)
    } finally {
      // They have threads and locks that outlive a session's Worker.
      await call("stopReplicating", {}).catch(() => undefined)
    }
  })
}

/** Brings a standby up to date once, or again and again until it is stopped. */
async function updateStandby(
  client: ZovaClient,
  { path, name, until }: Record<string, string>,
  control: ActionControl,
): Promise<string> {
  return replicating(client, async (call, signal) => {
    await call("startShipping", { path: path!, name: name! })
    for (;;) {
      const { applied, target } = await call("ship", { milliseconds: SLICE_MS })
      const done = applied >= target
      if (done && until === "once") return "The standby is up to date."
      if (control.signal.aborted || signal.aborted) {
        return done ? "Stopped. The standby is up to date." : "Stopped. The next update goes on from there."
      }
      control.progress(done ? `Up to date at entry ${number(target)}` : `Entry ${number(applied)} of ${number(target)}`)
      if (done) await Bun.sleep(SLICE_MS)
    }
  })
}

export function replicationPage(client: ZovaClient): PageLoader {
  const fromFolder: ToolAction = {
    id: "standby-from-folder",
    label: "Standby from export…",
    note: "Makes a standby from a folder that was exported here or on another computer.",
    fields: [
      { name: "folder", label: "Exported folder", kind: "folder" },
      { name: "path", label: "New standby file", kind: "saveFile", value: "standby.zova" },
    ],
    async run({ folder, path }) {
      await client.session((call) => call("createStandby", { path: zovaFile(path!), folder: folder! }), { readOnly: true })
      return "Created the standby"
    },
  }
  const promoteOther = promote((path) =>
    client.session((call) => call("promoteStandby", { path }), { readOnly: true }),
  )
  const notes = [
    "Replication keeps read-only copies of this database, called standbys, up to date. Every change goes into a history, which the producer writes and the standbys follow.",
  ]

  return async () => {
    const status = await client.read("replication", {})
    if (status.standby) {
      return {
        title: "Replication",
        notes: ["This database is a standby. It follows another database and cannot be changed."],
        actions: [promote((path) => client.alone("promoteStandby", { path }), client.path)],
      }
    }
    if (!status.enabled) {
      return {
        title: "Replication",
        notes: [...notes, "It is off for this database."],
        actions: [
          {
            id: "replication-enable",
            label: "Turn on…",
            writes: true,
            fields: OPTION_FIELDS,
            note: OPTIONS_NOTE,
            confirm: () => ({
              message: "Turn on replication?",
              detail: `While it is on, only programs that use Zova can open the database's files. SQLite tools cannot.\n\n${RECONNECTS}`,
              button: "Turn on",
            }),
            run: (values) => client.alone("enableReplication", readOptions(values)),
          },
          fromFolder,
          promoteOther,
        ],
      }
    }
    const { invalidation } = status
    return {
      title: "Replication",
      notes: [
        ...notes,
        "Rowhound can update a standby whose file it can reach from this computer. Zova leaves the way to other computers to your own programs.",
      ],
      warnings: invalidation
        ? [
            `The history ended at entry ${number(invalidation.lastValidK)}, because ${REASONS[invalidation.reason] ?? invalidation.reason}. Start a new history, and create the standbys again.`,
          ]
        : [],
      facts: [
        ["Entries in the history", number(status.lastK)],
        ["Not yet in the history", formatSize(status.copyLagBytes)],
        ["Kept for standbys", formatSize(status.retainedBytes)],
        ["Producer", status.producerRunning ? "Running" : "Not running"],
      ],
      actions: [
        {
          id: "standby-create",
          label: "New standby…",
          writes: true,
          fields: [{ name: "path", label: "New file", kind: "saveFile", value: "standby.zova" }, NAME],
          async run({ path, name }) {
            await client.write("createStandby", { path: zovaFile(path!), name: name! })
            return "Created the standby"
          },
        },
        {
          id: "standby-update",
          label: "Update standby…",
          writes: true,
          canStop: true,
          note: "Copies what changed since the last update. It runs the producer meanwhile, if nothing else does.",
          fields: [
            { name: "path", label: "Standby file", kind: "openFile" },
            NAME,
            {
              name: "until",
              label: "How long",
              kind: "choice",
              choices: [
                { value: "once", label: "Until it is up to date" },
                { value: "stopped", label: "Until I stop it" },
              ],
              value: "once",
            },
          ],
          run: (values, control) => updateStandby(client, values, control),
        },
        {
          id: "producer-run",
          label: "Run producer",
          writes: true,
          canStop: true,
          async run(_, control) {
            return replicating(client, async (call, signal) => {
              await call("startProducer", {})
              while (!control.signal.aborted && !signal.aborted) {
                await call("checkProducer", {})
                const { lastK, copyLagBytes } = await call("replication", {})
                control.progress(`Entries in the history: ${number(lastK)}. Waiting to go in: ${formatSize(copyLagBytes)}.`)
                await Bun.sleep(SLICE_MS)
              }
              return "Stopped the producer"
            })
          },
        },
        {
          id: "standby-export",
          label: "Export for a standby…",
          writes: true,
          note: "Writes a folder that you can take to another computer and make a standby from.",
          fields: [{ name: "folder", label: "Folder to put it in", kind: "folder" }, NAME],
          async run({ folder, name }) {
            const path = join(folder!, `${name}-export`)
            await client.write("exportStandby", { folder: path, name: name! })
            return `Exported to ${path}`
          },
        },
        fromFolder,
        promoteOther,
        {
          id: "standby-forget",
          label: "Forget standby…",
          writes: true,
          note: "Changes are no longer kept for it. Do this when a standby is gone.",
          fields: [NAME],
          async run({ name }) {
            await client.write("forgetStandby", { name: name! })
            return `No changes are kept for ${name} any more`
          },
        },
        {
          id: "replication-options",
          label: "Change limits…",
          writes: true,
          fields: OPTION_FIELDS,
          note: `${OPTIONS_NOTE} These replace the present choices, which Zova does not tell.`,
          async run(values) {
            await client.write("setReplicationOptions", readOptions(values))
            return "Changed the limits"
          },
        },
        {
          id: "replication-restart",
          label: "New history…",
          kind: "danger",
          writes: true,
          confirm: () => ({
            message: "Start a new history?",
            detail: `No standby can go on after this. Each has to be created again.\n\n${RECONNECTS}`,
            button: "Start a new history",
          }),
          run: () => client.alone("newHistory", {}),
        },
        {
          id: "replication-disable",
          label: "Turn off…",
          kind: "danger",
          writes: true,
          confirm: () => ({
            message: "Turn off replication?",
            detail: `The history is deleted, and no standby can go on after this. The database stays as it is.\n\n${RECONNECTS}`,
            button: "Turn off",
          }),
          run: () => client.alone("disableReplication", {}),
        },
      ],
    }
  }
}
