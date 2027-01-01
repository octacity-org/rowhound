import type { ZovaCall } from "@rowhound/driver-zova"
import type { ZovaClient } from "./client"
import type { ActionControl, PageLoader } from "./page"

/** How long the build goes on before it tells how far it is. */
const SLICE_MS = 100

const STATES: Record<string, string> = {
  incomplete: "Not finished",
  awaiting_validation: "Not finished",
  declared: "Almost finished",
  cancel_interrupted: "Partly removed",
  index_missing: "The index is gone",
  index_changed: "Another index has this name",
}

/** Runs a build, or the undoing of one, until it is done or stopped. Gives `false` if it was stopped. */
async function runBuild(
  client: ZovaClient,
  control: ActionControl,
  open: (call: ZovaCall) => Promise<boolean | void>,
  doing: string,
): Promise<boolean | null> {
  return client.session(async (call, signal) => {
    if ((await open(call)) === false) return null
    for (;;) {
      if (control.signal.aborted || signal.aborted) return false
      const { done, progress } = await call("stepIndexBuild", { milliseconds: SLICE_MS })
      if (done) return true
      const { runDone, runTotal } = progress
      control.progress(
        runDone < runTotal
          ? `${doing}: ${runDone.toLocaleString("en-US")} of ${runTotal.toLocaleString("en-US")} rows`
          : `${doing}: finishing`,
      )
    }
  })
}

const STOPPED = "Stopped. The build can go on later."

export function indexBuildsPage(client: ZovaClient): PageLoader {
  return async () => ({
    title: "Index builds",
    notes: [
      "CREATE INDEX stops everyone else from changing the database until it ends. A build here takes short turns instead, so that others can go on. It can be stopped and resumed.",
    ],
    actions: [
      {
        id: "index-build",
        label: "Build index…",
        writes: true,
        canStop: true,
        fields: [{ name: "sql", label: "Statement", placeholder: "CREATE INDEX name ON table (column)" }],
        async run({ sql }, control) {
          const done = await runBuild(client, control, (call) => call("startIndexBuild", { sql: sql! }), "Building")
          if (done === null) return "The index exists already."
          return done ? "The index is complete." : STOPPED
        },
      },
    ],
    lists: [
      {
        title: "Unfinished builds",
        columns: ["Index", "Table", "State", "Statement"],
        widths: [1, 1, 1, 3],
        empty: "There are none.",
        rows: (await client.read("indexBuilds", {})).map(({ name, table, state, targetSql }) => ({
          id: name,
          cells: [name, table, STATES[state] ?? state, targetSql],
          actions: [
            ...(["incomplete", "awaiting_validation", "declared"].includes(state)
              ? [
                  {
                    id: `index-resume-${name}`,
                    label: "Resume",
                    writes: true,
                    canStop: true,
                    async run(_: unknown, control: ActionControl) {
                      const open = (call: ZovaCall) => call("resumeIndexBuild", { name })
                      return (await runBuild(client, control, open, "Building"))
                        ? `The index ${name} is complete.`
                        : STOPPED
                    },
                  },
                ]
              : []),
            {
              id: `index-cancel-${name}`,
              label: "Cancel…",
              kind: "danger" as const,
              writes: true,
              canStop: true,
              confirm: () => ({
                message: `Cancel the build of "${name}"?`,
                detail: "What was built of the index is deleted. The table stays as it is.",
                button: "Cancel the build",
              }),
              async run(_: unknown, control: ActionControl) {
                const open = (call: ZovaCall) => call("cancelIndexBuild", { name })
                return (await runBuild(client, control, open, "Removing"))
                  ? `The build of ${name} is cancelled.`
                  : "Stopped. Cancel the build again to finish removing it."
              },
            },
          ],
        })),
      },
    ],
  })
}
