import { readClipboardText, writeClipboardText, type TextareaController } from "@solo/solid"
import type { MenuAction } from "../ui/context-menu"

/** Cut, copy, paste and select all. Solo's textarea has the shortcuts for them, but no menu. */
export function editMenu(editor: TextareaController): MenuAction[] {
  const range = () => {
    const { anchor, head } = editor.getSelections().at(-1) ?? { anchor: 0, head: 0 }
    return { start: Math.min(anchor, head), end: Math.max(anchor, head) }
  }
  const replace = (text: string) => {
    const { start, end } = range()
    const caret = start + text.length
    const selections = [{ anchor: caret, head: caret }]
    editor.applyEdits(editor.revision(), [{ start, end, text }], { selections })
    editor.setSelections(selections, { reveal: true })
  }
  const copy = () => {
    const { start, end } = range()
    writeClipboardText(editor.getText().slice(start, end))
  }
  const disabled = range().start === range().end
  return [
    {
      id: "edit.cut",
      label: "Cut",
      disabled,
      run() {
        copy()
        replace("")
      },
    },
    { id: "edit.copy", label: "Copy", disabled, run: copy },
    {
      id: "edit.paste",
      label: "Paste",
      run() {
        const text = readClipboardText()
        if (text) replace(text)
      },
    },
    {
      id: "edit.selectAll",
      label: "Select all",
      run: () => editor.setSelections([{ anchor: 0, head: editor.getText().length }]),
    },
  ]
}
