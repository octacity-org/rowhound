import type { WorkerLike, WorkerMessageTarget, WorkerResponse } from "./protocol.ts"
import type { Driver } from "./types.ts"
import { serveDriver } from "./worker.ts"

/**
 * What passes between the app and a shared Worker: a message of one session, or its end when there
 * is no `message`. The app sends the end to close a session, and the Worker once it has closed.
 */
interface ChannelMessage {
  channel: number
  message?: unknown
}

type HostListener = (event: { data?: unknown; message?: string; error?: unknown }) => void

/** `DriverSession` numbers its requests from 1. */
const CLOSE_REQUEST_ID = 0

/** Like `serveDriver`, for a Worker that `shareWorker` shares between sessions. */
export function serveSharedDriver(
  driver: Driver,
  target: WorkerMessageTarget = globalThis as unknown as WorkerMessageTarget,
): () => void {
  const channels = new Map<number, (data: unknown) => void>()

  const open = (channel: number) => {
    const listeners = new Set<(event: { data: unknown }) => void>()
    serveDriver(driver, {
      postMessage(message) {
        if ((message as WorkerResponse).id === CLOSE_REQUEST_ID) {
          channels.delete(channel)
          target.postMessage({ channel })
        } else {
          target.postMessage({ channel, message })
        }
      },
      addEventListener: (_type, listener) => void listeners.add(listener),
      removeEventListener: (_type, listener) => void listeners.delete(listener),
    })
    const receive = (data: unknown) => {
      for (const listener of listeners) listener({ data })
    }
    channels.set(channel, receive)
    return receive
  }

  const handleMessage = (event: { data: unknown }) => {
    const { channel, message } = event.data as ChannelMessage
    const receive = channels.get(channel) ?? open(channel)
    receive(message ?? { type: "close", id: CLOSE_REQUEST_ID })
  }

  target.addEventListener("message", handleMessage)
  return () => target.removeEventListener("message", handleMessage)
}

/**
 * Returns a `createWorker` for `DriverConnection` whose sessions all run in one Worker. It starts
 * with the first session and ends once the last one has closed. This is for a database that must
 * have a file open only once in the whole app. The Worker must use `serveSharedDriver`.
 */
export function shareWorker(createWorker: () => WorkerLike): () => WorkerLike {
  let shared: ReturnType<typeof start> | null = null
  let nextChannel = 1

  function start() {
    const worker = createWorker()
    const sessions = new Map<number, { messages: Set<HostListener>; errors: Set<HostListener> }>()
    /** Every session that the Worker may still have open. */
    const open = new Set<number>()
    const started = { worker, sessions, open }
    const end = () => {
      if (shared === started) shared = null
      worker.terminate()
    }
    worker.addEventListener("message", (event) => {
      const { channel, message } = event.data as ChannelMessage
      if (message === undefined) {
        open.delete(channel)
        if (open.size === 0) end()
        return
      }
      for (const listener of [...(sessions.get(channel)?.messages ?? [])]) listener({ data: message })
    })
    worker.addEventListener("error", (event) => {
      const listeners = [...sessions.values()].flatMap(({ errors }) => [...errors])
      end()
      for (const listener of listeners) listener(event)
    })
    return started
  }

  return () => {
    const { worker, sessions, open } = (shared ??= start())
    const channel = nextChannel++
    const listeners = { message: new Set<HostListener>(), error: new Set<HostListener>() }
    sessions.set(channel, { messages: listeners.message, errors: listeners.error })
    open.add(channel)
    return {
      postMessage: (message) => worker.postMessage({ channel, message }),
      addEventListener: (type, listener) => void listeners[type].add(listener),
      removeEventListener: (type, listener) => void listeners[type].delete(listener),
      terminate() {
        if (sessions.delete(channel)) worker.postMessage({ channel })
      },
    }
  }
}
