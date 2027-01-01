import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { WorkerLike } from "@rowhound/driver-api"
import { zovaDriver } from "@rowhound/driver-zova"
import { DEFAULT_RESULT_LIMITS } from "../src/results/result-set"
import { createWorkspace, type AskOptions, type Workspace } from "../src/workspace/workspace"
import type { FieldValues, ToolAction } from "../src/zova/page"
import type { ZovaSection, ZovaToolsController } from "../src/zova/tools"

const workerUrl = new URL("../../driver-zova/src/worker.ts", import.meta.url).href

let dir: string
let workspace: Workspace
let questions: AskOptions[]
/** Which button answers a question. */
let answer: number

const tools = (): ZovaToolsController => workspace.zovaTools()!
const page = () => {
  const { page, error } = tools().view()
  if (!page) throw new Error(error ?? "no page")
  return page
}
/** The rows of the shown page's lists, as text. */
const rows = (list = 0) => page().lists![list]!.rows.map(({ cells }) => cells)
const show = (section: ZovaSection) => tools().showSection(section)

function action(id: string): ToolAction {
  const shown = page()
  const all = [...(shown.actions ?? []), ...(shown.lists ?? []).flatMap(({ rows }) => rows.flatMap((row) => row.actions ?? []))]
  const found = all.find((candidate) => candidate.id === id)
  if (!found) throw new Error(`No action ${id}, only ${all.map(({ id }) => id).join(", ")}`)
  return found
}

/** Does what clicking an action and filling in its form does. Gives the reason if it failed. */
async function act(id: string, values?: FieldValues): Promise<string | null> {
  const chosen = action(id)
  await tools().start(chosen)
  if (chosen.fields) {
    const initial = Object.fromEntries(chosen.fields.map(({ name, kind, value }) => [name, kind === "saveFile" ? "" : (value ?? "")]))
    await tools().submit({ ...initial, ...values })
    const { form } = tools().view()
    if (form) {
      tools().closeForm()
      return form.error
    }
  }
  return tools().view().error
}

async function openRow(id: string, list = 0) {
  await tools().open(page().lists![list]!.rows.find((row) => row.id === id)!.open!)
}

async function sql(text: string) {
  const tab = workspace.activeTab()!
  const { document } = tab.highlighter
  tab.highlighter.edit([{ start: 0, end: document.text.length, text }])
  await workspace.runAll()
  const failed = tab.view().results.map(({ outcome }) => outcome()).find(({ kind }) => kind === "error")
  if (failed?.kind === "error") throw new Error(failed.message)
}

const connect = (id = "z", file = "main.zova", readOnly = "false") =>
  workspace.connect({
    id,
    name: file,
    driverId: "zova",
    config: { path: join(dir, file), readOnly },
    readOnly: false,
    confirmWrites: false,
  })

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "rowhound-zova-pane-"))
  await zovaDriver.createDatabase!(join(dir, "main.zova"))
  questions = []
  answer = 0
  workspace = createWorkspace({
    drivers: [zovaDriver],
    loadSecrets: async () => ({}),
    createWorker: () => new Worker(workerUrl) as unknown as WorkerLike,
    resultLimits: () => DEFAULT_RESULT_LIMITS,
    recordHistory: () => {},
    selectSavePath: async () => null,
    selectSqlFile: async () => null,
    async ask(options) {
      questions.push(options)
      return answer
    },
  })
  await connect()
  await workspace.openZova()
})

afterEach(async () => {
  await workspace.closeAll()
  rmSync(dir, { recursive: true, force: true })
})

describe("store files", () => {
  test("are made, detached and attached, and the tabs work on", async () => {
    const path = join(dir, "pictures.zova")
    expect(await act("store-create", { role: "object", path: path.replace(".zova", "") })).toBeNull()
    expect(rows()).toEqual([["Objects", "default", "object_store", path]])

    await workspace.newTab()
    await workspace.openZova()
    answer = 1
    await act("store-detach-object-default")
    expect(rows().length).toBe(1)
    answer = 0
    expect(await act("store-detach-object-default")).toBeNull()
    expect(questions.at(-1)!.message).toBe('Detach the store "default" (objects)?')
    expect(rows()).toEqual([])
    expect(existsSync(path)).toBe(true)
    for (const tab of workspace.tabs()) expect(tab.view().session.state).toBe("ready")
    await sql("CREATE TABLE t (id INTEGER)")

    expect(workspace.zova()).not.toBeNull()
    expect(await act("store-attach", { role: "object", path })).toBeNull()
    expect(rows().length).toBe(1)
  })

  test("a detach waits for an open transaction to end", async () => {
    await act("store-create", { role: "graph", path: join(dir, "graph.zova") })
    await sql("BEGIN")
    expect(await act("store-detach-graph-default")).toBe(
      "Query 1 has an open transaction. Commit it or roll it back first.",
    )
    expect(workspace.activeTab()!.view().session.transactionState).toBe("open")
  })
})

test("a form keeps its values after a failure, and says what is missing", async () => {
  await tools().start(action("store-create"))
  await tools().submit({ role: "object", path: " ", name: "x" })
  expect(tools().view().form?.error).toBe('"File" is empty.')
  await tools().submit({ role: "object", path: join(dir, "x.zova"), name: "No" })
  expect(tools().view().form?.error).toContain("A store's name has up to 32 characters")
  tools().closeForm()
  expect(tools().view().form).toBeNull()
})

test("the view belongs to its connection, and hides when something else needs the editor", async () => {
  expect(workspace.covered()).toBe(true)
  await workspace.openDiagram("main")
  expect(workspace.zova()).toBeNull()
  await workspace.openZova()
  expect(workspace.diagram()).toBeNull()
  workspace.closeZova()
  expect(workspace.covered()).toBe(false)

  await zovaDriver.createDatabase!(join(dir, "other.zova"))
  await connect("other", "other.zova", "true")
  await workspace.openZova()
  expect(workspace.zova()).toMatchObject({ connectionName: "other.zova", canWrite: false })
  await workspace.closeTab(workspace.activeTab()!)
  expect(workspace.zova()).toBeNull()
  await workspace.openZova()
  expect(workspace.zova()).toMatchObject({ connectionName: "main.zova", canWrite: true })
})
