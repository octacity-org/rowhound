import { errorText, type ZovaClient } from "./client"
import type { FieldValues, PageLoader, ToolAction, ToolPage } from "./page"
import { keyValuePage } from "./key-value"
import { graphsPage } from "./graphs"
import { indexBuildsPage } from "./index-builds"
import { objectsPage } from "./objects"
import { preparedPage } from "./prepared"
import { replicationPage } from "./replication"
import { storesPage } from "./stores"
import { trackingPage } from "./tracking"
import { vectorsPage } from "./vectors"

export const ZOVA_SECTIONS = [
  { id: "stores", label: "Store files", page: storesPage },
  { id: "objects", label: "Objects", page: objectsPage },
  { id: "key-value", label: "Key-value data", page: keyValuePage },
  { id: "vectors", label: "Vectors", page: vectorsPage },
  { id: "graphs", label: "Graphs", page: graphsPage },
  { id: "tracking", label: "Change tracking", page: trackingPage },
  { id: "indexes", label: "Index builds", page: indexBuildsPage },
  { id: "replication", label: "Replication", page: replicationPage },
  { id: "prepared", label: "Prepared transactions", page: preparedPage },
] as const

export type ZovaSection = (typeof ZOVA_SECTIONS)[number]["id"]

/** What the Zova pane shows. */
export interface ZovaView {
  readonly connectionName: string
  readonly canWrite: boolean
  readonly section: ZovaSection
  /** Whether there is a page to go back to. */
  readonly canGoBack: boolean
  /** The last page that loaded, or `null` while the first one loads. */
  readonly page: ToolPage | null
  readonly loading: boolean
  /** Why the page did not load, or why the last action without a form failed. */
  readonly error: string | null
  /** What the last action did. */
  readonly message: string | null
  /** The action that asks for values. */
  readonly form: { readonly action: ToolAction; readonly error: string | null } | null
  readonly running: { readonly action: ToolAction; readonly progress: string | null } | null
}

/** The state of the Zova pane of one connection. */
export interface ZovaToolsController {
  view(): ZovaView
  /** Loads the shown page again. */
  reload(): Promise<void>
  /** The view is closed. It loads nothing until `reload`. */
  hide(): void
  showSection(section: ZovaSection): Promise<void>
  open(page: PageLoader): Promise<void>
  back(): Promise<void>
  /** Runs an action, or opens its form first. */
  start(action: ToolAction): Promise<void>
  /** Runs the action of the open form. */
  submit(values: FieldValues): Promise<void>
  closeForm(): void
  stop(): void
  /** The end of the running action. */
  idle(): Promise<void>
}

export function createZovaTools(options: {
  client: ZovaClient
  connectionName: string
  ask: (question: { message: string; detail: string; buttons: string[] }) => Promise<number>
  /** The state is new. */
  publish: () => void
  /** An action may have changed the database. */
  onChanged: () => void
}): ZovaToolsController {
  const { client, ask } = options
  let view: ZovaView = {
    connectionName: options.connectionName,
    canWrite: client.canWrite,
    section: ZOVA_SECTIONS[0].id,
    canGoBack: false,
    page: null,
    loading: false,
    error: null,
    message: null,
    form: null,
    running: null,
  }
  let pages: PageLoader[] = [ZOVA_SECTIONS[0].page(client)]
  let load = 0
  let hidden = false
  let controller: AbortController | null = null
  let run: Promise<void> = Promise.resolve()

  function update(changes: Partial<ZovaView>) {
    if (changes.page !== undefined && changes.page !== view.page) view.page?.dispose?.()
    view = { ...view, ...changes }
    options.publish()
  }

  async function show(changes: Partial<ZovaView> = {}): Promise<void> {
    const id = ++load
    const canGoBack = pages.length > 1
    update({ error: null, message: null, ...changes, loading: !hidden, canGoBack })
    if (hidden) return
    try {
      const page = await pages.at(-1)!()
      if (id === load) update({ page, loading: false })
      else page.dispose?.()
    } catch (error) {
      if (id === load) update({ page: null, loading: false, error: errorText(error) })
    }
  }

  async function runAction(action: ToolAction, values: FieldValues): Promise<void> {
    if (view.running) return
    const fail = (error: string) =>
      update(view.form ? { running: null, form: { action, error } } : { running: null, error })
    const missing = action.fields?.find(({ name, optional }) => !optional && !values[name]?.trim())
    if (missing) return fail(`"${missing.label}" is empty.`)
    // Claimed before the question, so that a second click does not start it twice.
    update({ running: { action, progress: null }, error: null, message: null })
    const own = (controller = new AbortController())
    try {
      const question = action.confirm?.(values)
      if (question) {
        const { message, detail, button } = question
        if ((await ask({ message, detail, buttons: [button, "Cancel"] })) !== 0) {
          return update({ running: null })
        }
      }
      const result = await action.run(values, {
        signal: own.signal,
        progress: (progress) => update({ running: { action, progress } }),
      })
      if (typeof result === "function") pages.push(result)
      const done = typeof result === "object" ? result.back : result
      if (typeof result === "object" && pages.length > 1) pages.pop()
      await show({ running: null, form: null, message: typeof done === "string" ? done : null })
    } catch (error) {
      fail(errorText(error))
      // A part of it may be done.
      if (!view.form) await reloadQuietly()
    } finally {
      if (action.writes) options.onChanged()
    }
  }

  /** Keeps the message about a failed action. */
  async function reloadQuietly() {
    if (hidden) return
    const id = ++load
    const page = await pages.at(-1)!().catch(() => null)
    if (page && id === load) update({ page, loading: false })
    else page?.dispose?.()
  }

  return {
    view: () => view,
    reload() {
      hidden = false
      return show()
    },
    hide() {
      hidden = true
      load++
      update({ page: null, loading: false, form: view.running ? view.form : null })
    },
    async showSection(section) {
      pages = [ZOVA_SECTIONS.find(({ id }) => id === section)!.page(client)]
      await show({ section, page: null })
    },
    async open(page) {
      pages.push(page)
      await show()
    },
    async back() {
      if (pages.length > 1) pages.pop()
      await show()
    },
    async start(action) {
      if (view.running) return
      if (action.fields) update({ form: { action, error: null }, error: null, message: null })
      else await (run = runAction(action, {}))
    },
    async submit(values) {
      if (view.form) await (run = runAction(view.form.action, values))
    },
    closeForm() {
      if (!view.running) update({ form: null })
    },
    stop: () => controller?.abort(),
    idle: () => run,
  }
}
