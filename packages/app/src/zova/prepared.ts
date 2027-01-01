import type { ZovaClient } from "./client"
import type { PageLoader, ToolAction } from "./page"

const OUTCOMES = {
  prepared: "Waits for a decision",
  committed: "Committed",
  aborted: "Aborted",
  unknown: "Unknown. It was never prepared here, or its outcome was forgotten.",
} as const

export function preparedPage(client: ZovaClient): PageLoader {
  return async () => {
    const ids = await client.read("preparedTransactions", {})
    const hasStores = (await client.read("stores", {})).stores.length > 0
    return {
      title: "Prepared transactions",
      notes: [
        "A prepared transaction is saved but not visible until someone commits it by its id. A program that changes several databases together uses this, so that all of them change or none does.",
        "Until then nobody else can change the files that it uses.",
      ],
      actions: [
        {
          id: "transaction-prepare",
          label: "Prepare…",
          writes: true,
          note: "The statements can change the main file. Leave out BEGIN and COMMIT.",
          fields: [
            { name: "sql", label: "Statements" },
            { name: "id", label: "Id, 32 hexadecimal digits", placeholder: "A new one", optional: true },
            ...(hasStores
              ? [
                  {
                    name: "stores",
                    label: "Store files",
                    kind: "choice" as const,
                    choices: [
                      { value: "no", label: "The statements do not read them" },
                      { value: "read", label: "The statements read them" },
                    ],
                    value: "no",
                  },
                ]
              : []),
          ],
          async run({ sql, id, stores }) {
            const prepared = await client.write("prepareTransaction", {
              sql: sql!,
              ...(id?.trim() ? { id: id.trim() } : {}),
              readStores: stores === "read",
            })
            return transactionPage(client, prepared)
          },
        },
        {
          id: "transaction-find",
          label: "Look up…",
          fields: [{ name: "id", label: "Id" }],
          async run({ id }) {
            const wanted = id!.trim().toLowerCase()
            // Tells at once if it is not an id.
            await client.read("preparedOutcome", { id: wanted })
            return transactionPage(client, wanted)
          },
        },
      ],
      lists: [
        {
          title: "Waiting for a decision",
          columns: ["Id"],
          empty: "There are none.",
          rows: ids.map((id) => ({ id, cells: [id], open: transactionPage(client, id) })),
        },
      ],
    }
  }
}

function transactionPage(client: ZovaClient, id: string): PageLoader {
  const decide = (decision: "commit" | "abort"): ToolAction => ({
    id: `transaction-${decision}`,
    label: decision === "commit" ? "Commit…" : "Abort…",
    kind: decision === "commit" ? undefined : "danger",
    writes: true,
    confirm: () => ({
      message: decision === "commit" ? "Commit this transaction?" : "Abort this transaction?",
      detail: `${decision === "commit" ? "Its changes become visible." : "Its changes are deleted."} This cannot be undone. If another program prepared it, that program should decide.`,
      button: decision === "commit" ? "Commit" : "Abort",
    }),
    async run() {
      const outcome = await client.write("resolvePrepared", { id, decision })
      const wanted = decision === "commit" ? "committed" : "aborted"
      if (outcome !== wanted) return `It was decided before: ${OUTCOMES[outcome]}`
    },
  })
  return async () => {
    const outcome = await client.read("preparedOutcome", { id })
    return {
      title: "Prepared transaction",
      facts: [
        ["Id", id],
        ["State", OUTCOMES[outcome]],
      ],
      actions:
        outcome === "prepared"
          ? [decide("commit"), decide("abort")]
          : outcome === "unknown"
            ? []
            : [
                {
                  id: "transaction-forget",
                  label: "Forget outcome…",
                  kind: "danger",
                  writes: true,
                  confirm: () => ({
                    message: "Forget how this transaction ended?",
                    detail: "Do this only once no program will ask for it. The id must not be used again.",
                    button: "Forget",
                  }),
                  async run() {
                    await client.write("forgetPrepared", { id })
                    return { back: "Forgot the outcome" }
                  },
                },
              ],
    }
  }
}
