import { createSignal, onCleanup, Show, type Accessor } from "solid-js"
import { Dialog, Text, View } from "@solo/solid"
import type { SshPrompt } from "@rowhound/driver-api"
import { soloTheme, type ShellTheme } from "../shell/theme"
import { ActionButton, TextField } from "../ui/controls"
import type { SshPrompts } from "./ssh-prompts"

const TITLES: Record<SshPrompt["kind"], string> = {
  "host-key": "Unknown SSH server",
  confirm: "SSH question",
  notice: "SSH is waiting",
  secret: "SSH login",
}

function SshPromptForm(props: {
  prompt: SshPrompt
  onAnswer: (answer: string | null) => void
  theme: Accessor<ShellTheme>
}) {
  const [text, setText] = createSignal("")
  const kind = () => props.prompt.kind
  // The buttons ask the last line's "(yes/no)" question.
  const message = () =>
    kind() === "host-key"
      ? props.prompt.message.replace(/\n?.*\(yes\/no.*$/, "")
      : props.prompt.message

  return (
    <View style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <Text style={{ fontSize: 13, lineHeight: 19, color: props.theme().text }}>{message()}</Text>
      <Show when={kind() === "host-key"}>
        <Text style={{ fontSize: 12, lineHeight: 17, color: props.theme().textMuted }}>
          Check that the fingerprint is your server's. If you connect, its key is saved in your
          known_hosts file, and SSH refuses the server if the key ever changes.
        </Text>
      </Show>
      <Show when={kind() === "secret"}>
        <TextField
          theme={props.theme}
          testId="ssh-prompt-input"
          value={text()}
          masked
          onChange={setText}
          onSubmit={() => props.onAnswer(text())}
        />
      </Show>
      <View style={{ display: "flex", flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
        <ActionButton
          theme={props.theme}
          testId="ssh-prompt-cancel"
          label="Cancel"
          onClick={() => props.onAnswer(null)}
        />
        <Show when={kind() === "confirm"}>
          <ActionButton
            theme={props.theme}
            testId="ssh-prompt-no"
            label="No"
            onClick={() => props.onAnswer("no")}
          />
        </Show>
        <Show when={kind() !== "notice"}>
          <ActionButton
            theme={props.theme}
            testId="ssh-prompt-accept"
            label={
              kind() === "host-key" ? "Save key and connect" : kind() === "confirm" ? "Yes" : "Continue"
            }
            kind="primary"
            onClick={() => props.onAnswer(kind() === "secret" ? text() : "yes")}
          />
        </Show>
      </View>
    </View>
  )
}

/** Shows what `ssh` asks while connecting. */
export function SshPromptDialog(props: { prompts: SshPrompts; theme: Accessor<ShellTheme> }) {
  const { prompts } = props
  onCleanup(() => prompts.cancelAll())
  return (
    <Dialog
      testId="ssh-prompt-dialog"
      open={prompts.current() !== null}
      onOpenChange={(open) => {
        if (!open) prompts.answer(null)
      }}
      title={TITLES[prompts.current()?.kind ?? "secret"]}
      theme={soloTheme(props.theme())}
      style={{ width: 440, backgroundColor: props.theme().raisedBg }}
    >
      {/* Mounted per question, so no answer carries over to the next one. */}
      <Show when={prompts.current()} keyed>
        {(prompt) => (
          <SshPromptForm prompt={prompt} onAnswer={prompts.answer} theme={props.theme} />
        )}
      </Show>
    </Dialog>
  )
}
