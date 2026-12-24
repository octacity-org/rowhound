import { describe, expect, test } from "vitest"
import type { SshPrompt } from "@rowhound/driver-api"
import { createSshPrompts, type SshPrompts } from "../src/connections/ssh-prompts"
import { SshPromptDialog } from "../src/connections/SshPromptDialog"
import { getShellTheme } from "../src/shell/theme"
import { findByTestId, mountApp, subtreeText } from "./test-renderer"

const HOST_KEY_MESSAGE = [
  "The authenticity of host 'bastion (192.0.2.1)' can't be established.",
  "ED25519 key fingerprint is SHA256:abc.",
  "Are you sure you want to continue connecting (yes/no/[fingerprint])?",
].join("\n")

function prompt(overrides: Partial<SshPrompt> = {}): SshPrompt {
  return {
    kind: "secret",
    message: "deploy@bastion's password:",
    signal: new AbortController().signal,
    ...overrides,
  }
}

function mount(prompts: SshPrompts) {
  const root = mountApp(() => (
    <SshPromptDialog prompts={prompts} theme={() => getShellTheme("dark")} />
  ))
  const { renderer } = root
  return {
    root,
    has: (testId: string) => Boolean(findByTestId(renderer, testId)),
    text() {
      const dialog = findByTestId(renderer, "ssh-prompt-dialog")
      return dialog ? subtreeText(renderer, dialog) : ""
    },
  }
}

// The mock renderer delivers no events, so clicking and typing are not covered here.
describe("SSH prompt dialog (#17)", () => {
  test("shows an unknown server's fingerprint and what accepting it does", () => {
    const prompts = createSshPrompts()
    const { root, text, has } = mount(prompts)
    try {
      expect(text()).toBe("")
      void prompts.ask(prompt({ kind: "host-key", message: HOST_KEY_MESSAGE }))
      expect(text()).toContain("SHA256:abc")
      expect(text()).toContain("known_hosts")
      expect(text()).not.toContain("yes/no")
      expect(has("ssh-prompt-input")).toBe(false)
      expect(has("ssh-prompt-accept")).toBe(true)
    } finally {
      root.unmount()
    }
  })

  test("shows ssh's own question for a secret, with a field that hides the text", () => {
    const prompts = createSshPrompts()
    const { root, text } = mount(prompts)
    try {
      void prompts.ask(prompt())
      expect(text()).toContain("deploy@bastion's password:")
      expect(findByTestId(root.renderer, "ssh-prompt-input")!.customProps.masked).toBe(true)
    } finally {
      root.unmount()
    }
  })

  test("a notice can only be cancelled", () => {
    const prompts = createSshPrompts()
    const { root, text, has } = mount(prompts)
    try {
      void prompts.ask(prompt({ kind: "notice", message: "Confirm user presence for key" }))
      expect(text()).toContain("Confirm user presence for key")
      expect(has("ssh-prompt-accept")).toBe(false)
      expect(has("ssh-prompt-cancel")).toBe(true)
    } finally {
      root.unmount()
    }
  })

  test("asks one question at a time and closes withdrawn ones", async () => {
    const prompts = createSshPrompts()
    const { root, text } = mount(prompts)
    const first = new AbortController()
    try {
      const withdrawn = prompts.ask(prompt({ message: "First:", signal: first.signal }))
      const answered = prompts.ask(prompt({ message: "Second:" }))
      expect(text()).toContain("First:")
      expect(text()).not.toContain("Second:")

      first.abort()
      expect(await withdrawn).toBeNull()
      expect(text()).toContain("Second:")

      prompts.answer("code")
      expect(await answered).toBe("code")
      expect(text()).toBe("")
    } finally {
      root.unmount()
    }
  })

  test("cancels its questions when it goes away", async () => {
    const prompts = createSshPrompts()
    const { root } = mount(prompts)
    const asked = prompts.ask(prompt())
    root.unmount()
    expect(await asked).toBeNull()
  })
})
