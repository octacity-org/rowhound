import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { FieldValues, ToolField } from "./page"

export const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex")

/** The bytes as text, or `null` if they are something else. The end may be cut off. */
function asText(bytes: Uint8Array): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true })
    // Control characters other than tabs and line ends mean that it only looks like text.
    return /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) ? null : text
  } catch {
    return null
  }
}

/** Bytes on one line, as text where they are text. */
export function showBytes(bytes: Uint8Array): string {
  if (bytes.length === 0) return "(empty)"
  return asText(bytes)?.replace(/\s/g, " ") ?? `0x${toHex(bytes)}`
}

/** Bytes as text, or else the first ones in hexadecimal digits with their characters beside them. */
export function bytesPreview(bytes: Uint8Array): string {
  const text = asText(bytes)
  if (text !== null) return text
  const lines: string[] = []
  for (let at = 0; at < Math.min(bytes.length, 4096); at += 16) {
    const part = bytes.slice(at, at + 16)
    const digits = [...part].map((byte) => byte.toString(16).padStart(2, "0")).join(" ")
    const characters = [...part].map((byte) => (byte > 31 && byte < 127 ? String.fromCharCode(byte) : ".")).join("")
    lines.push(`${at.toString(16).padStart(8, "0")}  ${digits.padEnd(47)}  ${characters}`)
  }
  return lines.join("\n")
}

/** The ending of the image's file, or `null` if the bytes are no image that the app can draw. */
export function imageKind(bytes: Uint8Array): string | null {
  const start = Buffer.from(bytes.slice(0, 12)).toString("latin1")
  if (start.startsWith("\x89PNG\r\n")) return "png"
  if (start.startsWith("\xff\xd8\xff")) return "jpg"
  if (start.startsWith("GIF8")) return "gif"
  return start.startsWith("RIFF") && start.endsWith("WEBP") ? "webp" : null
}

/** Puts an image in a file, which is the only place that the app can draw one from. */
export function writePreview(bytes: Uint8Array, kind: string): { path: string; dispose: () => void } {
  const folder = mkdtempSync(join(tmpdir(), "rowhound-preview-"))
  const path = join(folder, `image.${kind}`)
  writeFileSync(path, bytes)
  chmodSync(path, 0o600)
  return { path, dispose: () => rmSync(folder, { recursive: true, force: true }) }
}

export function formatSize(bytes: number): string {
  const units = ["bytes", "KB", "MB", "GB", "TB"]
  let value = bytes
  let unit = 0
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000
    unit++
  }
  if (unit === 0) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`
}

/** Says how the other fields of a form are written. */
export const FORMAT: ToolField = {
  name: "format",
  label: "Written as",
  kind: "choice",
  choices: [
    { value: "text", label: "Text" },
    { value: "hex", label: "Hexadecimal digits" },
  ],
  value: "text",
}

/** Reads the value of a field as hexadecimal digits. */
export function readBytes(values: FieldValues, name: string): string {
  const typed = values[name] ?? ""
  if (values.format !== "hex") return Buffer.from(typed).toString("hex")
  const digits = typed.replace(/^0x/i, "").replace(/\s/g, "")
  if (!/^([0-9a-f]{2})*$/i.test(digits)) {
    throw new Error("Hexadecimal digits are 0–9 and a–f, two for each byte.")
  }
  return digits.toLowerCase()
}
