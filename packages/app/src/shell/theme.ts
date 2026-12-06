import type { SystemAppearance } from "@solo/solid"

export interface ShellTheme {
  readonly appearance: SystemAppearance
  readonly bg: string
  readonly surface: string
  readonly sidebarBg: string
  readonly menuBarBg: string
  readonly menuDropdownBg: string
  readonly statusBarBg: string
  readonly border: string
  readonly text: string
  readonly textMuted: string
  readonly accent: string
  readonly hoverBg: string
}

export const LIGHT_THEME: ShellTheme = {
  appearance: "light",
  bg: "#f8f9fa",
  surface: "#ffffff",
  sidebarBg: "#f1f3f5",
  menuBarBg: "#eceef0",
  menuDropdownBg: "#ffffff",
  statusBarBg: "#eceef0",
  border: "#d8dde3",
  text: "#1a1f24",
  textMuted: "#5c6670",
  accent: "#2563eb",
  hoverBg: "#e3e7ec",
}

export const DARK_THEME: ShellTheme = {
  appearance: "dark",
  bg: "#12151a",
  surface: "#181c23",
  sidebarBg: "#151920",
  menuBarBg: "#1b2028",
  menuDropdownBg: "#202630",
  statusBarBg: "#1b2028",
  border: "#2a313c",
  text: "#e6ebf2",
  textMuted: "#8f9aa8",
  accent: "#60a5fa",
  hoverBg: "#262d38",
}

export function getShellTheme(appearance: SystemAppearance): ShellTheme {
  return appearance === "dark" ? DARK_THEME : LIGHT_THEME
}
