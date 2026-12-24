import { createSignal, type Accessor } from "solid-js"
import {
  createSystemSshTunnel,
  type SshPrompt,
  type SshPromptHandler,
  type SshTunnelFactory,
} from "@rowhound/driver-api"

/** The questions `ssh` asks while connecting, shown one at a time. */
export interface SshPrompts {
  current: Accessor<SshPrompt | null>
  ask: SshPromptHandler
  /** Answers the current question. `null` cancels its connection. */
  answer(answer: string | null): void
  cancelAll(): void
}

export function createSshPrompts(): SshPrompts {
  // Plain state is the source of truth, because a signal shows a new value
  // only after Solid's next flush.
  let waiting: { prompt: SshPrompt; resolve(answer: string | null): void }[] = []
  // `ownedWrite` because the dialog cancels its questions while Solid removes it.
  const [current, setCurrent] = createSignal<SshPrompt | null>(null, { ownedWrite: true })
  const publish = () => setCurrent(waiting[0]?.prompt ?? null)

  function finish(prompt: SshPrompt, answer: string | null) {
    const entry = waiting.find((other) => other.prompt === prompt)
    if (!entry) return
    waiting = waiting.filter((other) => other !== entry)
    publish()
    entry.resolve(answer)
  }

  return {
    current,
    ask(prompt) {
      return new Promise((resolve) => {
        if (prompt.signal.aborted) return resolve(null)
        waiting.push({ prompt, resolve })
        prompt.signal.addEventListener("abort", () => finish(prompt, null), { once: true })
        publish()
      })
    },
    answer(answer) {
      if (waiting[0]) finish(waiting[0].prompt, answer)
    },
    cancelAll() {
      for (const { prompt } of [...waiting]) finish(prompt, null)
    },
  }
}

/** Opens tunnels whose questions go to `ask`. */
export function promptingSshTunnel(ask: SshPromptHandler): SshTunnelFactory {
  // Vite replaces this with a path in a normal build and with "" in a package,
  // whose own executable answers `ssh`. See vite.config.ts and scripts/package.ts.
  const script = process.env.ROWHOUND_ASKPASS_SCRIPT
  const askpassCommand = script ? [process.execPath, script] : [process.execPath]
  return (params) => createSystemSshTunnel(params, { askpassCommand, onPrompt: ask })
}
