import { For, Show } from "solid-js"
import { View, type SystemAppearance } from "@solo/solid"
// The DuckDB, SQLite and PostgreSQL logos come from simple-icons (CC0). The Zova logo is
// traced from Zova's own, with one file per colour.
// @ts-expect-error Vite `?raw` virtual module
import duckdbLogo from "../../../../assets/databases/duckdb.svg?raw"
// @ts-expect-error Vite `?raw` virtual module
import postgresLogo from "../../../../assets/databases/postgresql.svg?raw"
// @ts-expect-error Vite `?raw` virtual module
import sqliteLogo from "../../../../assets/databases/sqlite.svg?raw"
// @ts-expect-error Vite `?raw` virtual module
import zovaOlive from "../../../../assets/databases/zova-olive.svg?raw"
// @ts-expect-error Vite `?raw` virtual module
import zovaTeal from "../../../../assets/databases/zova-teal.svg?raw"
// @ts-expect-error Vite `?raw` virtual module
import smallMark from "../../../../assets/files-small/rowhound-small-mark.svg?raw"
// @ts-expect-error Vite `?raw` virtual module
import largeLogo from "../../../../assets/files/rowhound-night.svg?raw"

// Solo paints an SVG as a mask in `style.color`, so only the shapes matter.
const dataUrl = (svg: string) => `data:image/svg+xml,${encodeURIComponent(svg)}`

const SMALL_MARK = dataUrl(smallMark)
/** The logo without its background square, which would fill the whole mask. */
const LARGE_MARK = dataUrl((largeLogo as string).replace(/<rect[^>]*>/, ""))

/** Paths on a 16 × 16 grid, drawn with a 1.4 stroke. */
const PATHS = {
  plus: "M8 3v10M3 8h10",
  close: "M4 4l8 8M12 4l-8 8",
  newDatabase:
    "M2.5 4c0-1 2-1.8 4.5-1.8s4.5.8 4.5 1.8-2 1.8-4.5 1.8S2.5 5 2.5 4zM2.5 4v7.5c0 1 1.9 1.8 4.3 1.8M11.5 4v3.5M12 9.5v5M9.5 12h5",
  folder: "M2 12.5v-9h4l1.5 2H14v7z",
  newFolder: "M8 12.5H2v-9h4l1.5 2H14v2.5M12 9.5v5M9.5 12h5",
  file: "M4 2h5l3.5 3.5V14H4zM9 2v3.5h3.5",
  pencil: "M3 13l.7-3L10.5 3.2l2.3 2.3L6 12.3zM9 4.7L11.3 7",
  refresh: "M13 8a5 5 0 1 1-1.5-3.6M13 2.5v2.7h-2.7",
  chevronRight: "M6 4l4 4-4 4",
  chevronDown: "M4 6l4 4 4-4",
  schema: "M3 4c0-1.1 2.2-2 5-2s5 .9 5 2-2.2 2-5 2-5-.9-5-2zM3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4M3 8c0 1.1 2.2 2 5 2s5-.9 5-2",
  table: "M2.5 3h11v10h-11zM2.5 6.5h11M6.5 6.5V13",
  view: "M1.5 8C3 5.2 5.3 3.8 8 3.8S13 5.2 14.5 8C13 10.8 10.7 12.2 8 12.2S3 10.8 1.5 8zM8 6.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6z",
  key: "M5.2 7.6a2.7 2.7 0 1 0 0 5.4 2.7 2.7 0 0 0 0-5.4zM7.2 8.4L13 2.6M10.5 5.1l2 2",
  column: "M5 8h6",
  index: "M3 4h10M3 8h7M3 12h4",
  constraint: "M6.5 9.5l3-3M7 4.5l1-1a3 3 0 0 1 4.5 4.5l-1 1M9 11.5l-1 1A3 3 0 0 1 3.5 8l1-1",
  export: "M8 2.5v7.5M5 7l3 3 3-3M3 13.5h10",
  import: "M8 10V2.5M5 7l3 3 3-3M3 9.5v4h10v-4",
  plan: "M6 2.5h4v3H6zM2 10.5h4v3H2zM10 10.5h4v3h-4zM8 5.5V8M4 10.5V8h8v2.5",
  play: "M5 3.2v9.6L12.5 8z",
  stop: "M4.5 4.5h7v7h-7z",
  check: "M3 8.5l3.3 3.3L13 4.8",
  undo: "M6 3L3 6l3 3M3 6h6a3.5 3.5 0 0 1 0 7H6",
  lock: "M4 7.5h8V13H4zM5.5 7.5V5.3a2.5 2.5 0 0 1 5 0v2.2",
} as const

export type IconName = keyof typeof PATHS

const FILLED: ReadonlySet<IconName> = new Set(["play", "stop"])

const ICONS = Object.fromEntries(
  Object.entries(PATHS).map(([name, path]) => [
    name,
    dataUrl(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="${path}" fill="${
        FILLED.has(name as IconName) ? "#000" : "none"
      }" stroke="#000" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    ),
  ]),
) as Record<IconName, string>

export function Icon(props: { name: IconName; colour: string; size?: number }) {
  return (
    <svg
      src={ICONS[props.name]}
      style={{
        width: props.size ?? 14,
        height: props.size ?? 14,
        flexShrink: 0,
        color: props.colour,
      }}
    />
  )
}

/** The hound. Sizes up to 32 px use the version of the logo drawn for them. */
export function LogoMark(props: { size: number; colour: string }) {
  return (
    <svg
      src={props.size <= 32 ? SMALL_MARK : LARGE_MARK}
      style={{ width: props.size, height: props.size, flexShrink: 0, color: props.colour }}
    />
  )
}

type LogoLayer = { src: string } & Record<SystemAppearance, string>

/** Each database's logo, by driver id, as shapes painted over each other. */
const DATABASE_LOGOS: Record<string, readonly LogoLayer[]> = {
  duckdb: [{ src: dataUrl(duckdbLogo), light: "#8a7a00", dark: "#fff000" }],
  sqlite: [{ src: dataUrl(sqliteLogo), light: "#0f6fa8", dark: "#4aa8e0" }],
  postgres: [{ src: dataUrl(postgresLogo), light: "#336791", dark: "#7ba6dc" }],
  zova: [
    { src: dataUrl(zovaOlive), light: "#7d8f52", dark: "#b9c98f" },
    { src: dataUrl(zovaTeal), light: "#3f8270", dark: "#79b8a0" },
  ],
}

/** A database's logo, or a plain database icon for a driver without one. */
export function DatabaseLogo(props: {
  driverId: string
  appearance: SystemAppearance
  size: number
  /** The colour of the plain icon. */
  colour: string
}) {
  return (
    <View
      testId={`database-logo-${props.driverId}`}
      style={{ width: props.size, height: props.size, flexShrink: 0, position: "relative" }}
    >
      <Show
        when={DATABASE_LOGOS[props.driverId]}
        fallback={<Icon name="schema" colour={props.colour} size={props.size} />}
      >
        <For each={DATABASE_LOGOS[props.driverId]}>
          {(layer) => (
            <svg
              src={layer.src}
              style={{
                pointerEvents: "none",
                position: "absolute",
                top: 0,
                left: 0,
                width: props.size,
                height: props.size,
                color: layer[props.appearance],
              }}
            />
          )}
        </For>
      </Show>
    </View>
  )
}
