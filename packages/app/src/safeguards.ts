import type { DriverError } from "@rowhound/driver-api"
import type { TabSessionSnapshot } from "./session-manager.ts"

export const CONNECTION_COLOURS = [
  "red",
  "orange",
  "amber",
  "green",
  "teal",
  "blue",
  "purple",
  "slate",
] as const

export type ConnectionColour = (typeof CONNECTION_COLOURS)[number] | `#${string}`

const NAMED_COLOUR_SET = new Set<string>(CONNECTION_COLOURS)
const HEX_COLOUR_RE = /^#[0-9a-fA-F]{6}$/

export function resolveConnectionColour(value: string | null | undefined): ConnectionColour | null {
  if (!value) return null
  const trimmed = value.trim()
  if (NAMED_COLOUR_SET.has(trimmed)) {
    return trimmed as ConnectionColour
  }
  if (HEX_COLOUR_RE.test(trimmed)) {
    return trimmed as `#${string}`
  }
  return null
}

export interface ClassifiedStatement {
  text: string
  kind: "read" | "write" | "unknown"
}

export interface ConnectionSafeguardOptions {
  readOnly: boolean
  confirmWrites: boolean
}

export interface SafeguardEvaluation {
  readOnly: boolean
  requiresConfirmation: boolean
  flaggedStatements: ClassifiedStatement[]
}

export function evaluateQuerySafeguards(
  statements: readonly ClassifiedStatement[],
  options: ConnectionSafeguardOptions,
): SafeguardEvaluation {
  const flaggedStatements = options.confirmWrites
    ? statements.filter((s) => s.kind === "write" || s.kind === "unknown")
    : []

  return {
    readOnly: options.readOnly,
    requiresConfirmation: flaggedStatements.length > 0,
    flaggedStatements,
  }
}

export function describeBusyLock(
  error: DriverError,
  currentTabId: string,
  connectionTabs: readonly TabSessionSnapshot[],
): string {
  if (error.kind !== "busy") {
    return error.message
  }

  const holders = connectionTabs.filter(
    (tab) =>
      tab.tabId !== currentTabId &&
      (tab.transactionState === "open" || tab.transactionState === "failed") &&
      tab.hasUncommittedWrite,
  )

  if (holders.length === 0) {
    return error.message
  }

  if (holders.length === 1) {
    return `Database is locked by tab "${holders[0]!.title}" which has an open transaction.`
  }

  const names = holders.map((t) => `"${t.title}"`).join(", ")
  return `Database is locked by tabs with open transactions: ${names}.`
}
