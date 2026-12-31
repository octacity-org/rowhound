import type { Dialect, ObjectColumn } from "./types.ts"

const words = (text: string) => text.split(" ")
const FIRST = words("Anna Ben Clara David Elif Farid Grace Hugo Ines Jonas Kemal Lena Marco Nadia Omar Petra Quinn Rosa Samir Tara Umut Vera Wei Yuki Zoe Amir Bianca Carlos Dilan Emma")
const LAST = words("Anderson Becker Costa Demir Evans Fischer Garcia Hansen Ito Jensen Kaya Lopez Meyer Nowak Olsen Patel Rossi Schmidt Tanaka Usman Virtanen Weber Yilmaz Zhang Moreau Novak Silva Kim Brown Dubois")
const PLACES: [city: string, country: string, code: string, state: string][] = [
  ["Berlin", "Germany", "DE", "Berlin"], ["Istanbul", "Türkiye", "TR", "Istanbul"],
  ["Lisbon", "Portugal", "PT", "Lisbon"], ["Toronto", "Canada", "CA", "Ontario"],
  ["Osaka", "Japan", "JP", "Osaka"], ["Austin", "United States", "US", "Texas"],
  ["Lyon", "France", "FR", "Rhône"], ["Kraków", "Poland", "PL", "Lesser Poland"],
  ["Cape Town", "South Africa", "ZA", "Western Cape"], ["Melbourne", "Australia", "AU", "Victoria"],
  ["São Paulo", "Brazil", "BR", "São Paulo"], ["Bergen", "Norway", "NO", "Vestland"],
]
const ADJECTIVES = words("Blue Bright Classic Compact Copper Double Early Folding Gentle Green Heavy Large Light Little Modern Northern Plain Quiet Rapid Silver Simple Small Soft Wooden")
const THINGS = words("Basket Bench Bottle Bowl Chair Clock Desk Drawer Frame Kettle Lamp Mirror Notebook Pillow Plate Rack Shelf Stool Table Tent Towel Tray Vase Wallet")
const COLOURS = words("red green blue black white yellow orange purple grey brown")
const STREETS = ["Oak Street", "Mill Lane", "Station Road", "Park Avenue", "Hill Street", "River Road", "Church Street", "Garden Way"]
const SENTENCES = [
  "Arrived on time and in good condition.", "Please call before delivery.", "Checked by the team last week.",
  "Needs a second look next month.", "The customer asked for an update.", "Works as described.",
  "Moved here from the old system.", "Waiting for more information.", "Nothing else to add.",
]

export const pick = <T>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)]!
/** A whole number, with both ends included. */
export const between = (low: number, high: number) => low + Math.floor(Math.random() * (high - low + 1))
export const quote = (text: string) => `'${text.replaceAll("'", "''")}'`

/** What the columns of one row share, so that a row's email fits its name. */
export interface Subject {
  first: string
  last: string
  place: (typeof PLACES)[number]
}
export const newSubject = (): Subject => ({ first: pick(FIRST), last: pick(LAST), place: pick(PLACES) })

/** The parts of an identifier such as `firstName` or `first_name`, joined by `_`. */
export const plainName = (name: string) =>
  name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[\s-]+/g, "_").toLowerCase()

const handle = ({ first, last }: Subject) => `${first}.${last}`.toLowerCase()
const phrase = () => `${pick(ADJECTIVES)} ${pick(THINGS)}`

const TEXTS: [RegExp, (subject: Subject) => string][] = [
  [/e_?mail/, (subject) => `${handle(subject)}@example.com`],
  [/(^|_)(first|given|fore)_?name/, ({ first }) => first],
  [/(^|_)(last|sur|family)_?name/, ({ last }) => last],
  [/(user|login|nick)_?name|^(login|username|handle)$/, handle],
  [/(company|organi[sz]ation|employer|vendor|supplier)/, () => `${pick(LAST)} ${pick(["Ltd", "Group", "& Sons", "Trading"])}`],
  [/country_?(code|iso)|iso_?country/, ({ place }) => place[2]],
  [/country/, ({ place }) => place[1]],
  [/city|town/, ({ place }) => place[0]],
  [/(^|_)(state|region|province)$/, ({ place }) => place[3]],
  [/(zip|postal|post)_?code|^zip$/, () => String(between(10000, 99999))],
  [/ip_?addr|(^|_)ip$/, () => `192.0.2.${between(1, 254)}`],
  [/street|address/, () => `${between(1, 199)} ${pick(STREETS)}`],
  [/phone|mobile|(^|_)tel(_|$)/, () => `+1 555 01${between(10, 99)}`],
  [/url|website|link|homepage/, () => `https://example.com/${pick(THINGS).toLowerCase()}`],
  [/slug/, () => phrase().toLowerCase().replace(" ", "-")],
  [/colou?r/, () => pick(COLOURS)],
  [/currency/, () => pick(["EUR", "USD", "GBP", "JPY", "TRY"])],
  [/lang|locale/, () => pick(["en", "de", "tr", "fr", "es", "ja"])],
  [/(^|_)status$/, () => pick(["new", "active", "done"])],
  [/description|comment|note|body|content|message|summary|bio|remark|review/, () => `${pick(SENTENCES)} ${pick(SENTENCES)}`],
  [/full_?name|author|contact|owner|(customer|person|employee)_?name/, ({ first, last }) => `${first} ${last}`],
]
const PEOPLE = /customer|user|person|people|employee|author|contact|member|student|teacher|patient|client|staff|artist|actor/

/** Makes text for a column by its name, or `null` when the name says nothing. */
export function textMaker(table: string, column: string): ((subject: Subject) => string) | null {
  const name = plainName(column)
  if (/^(name|display_name)$/.test(name) && PEOPLE.test(plainName(table))) {
    return ({ first, last }) => `${first} ${last}`
  }
  const found = TEXTS.find(([pattern]) => pattern.test(name))
  if (found) return found[1]
  return /(^|_)(name|title|label|subject)$/.test(name) ? phrase : null
}
export const anyText = phrase

export type ValueKind =
  | "array" | "bool" | "uuid" | "json" | "interval" | "timestamp" | "date" | "time"
  | "integer" | "decimal" | "float" | "text" | "bytes" | "inet" | "other"

export function valueKind(type: string, dialect: Dialect): ValueKind {
  const lower = type.toLowerCase()
  if (/\[\d*\]$/.test(lower)) return "array"
  if (/^bool/.test(lower)) return "bool"
  if (/^(uuid|uniqueidentifier)/.test(lower)) return "uuid"
  if (/^json/.test(lower)) return "json"
  if (/^interval/.test(lower)) return "interval"
  if (/^(timestamp|datetime)/.test(lower)) return "timestamp"
  if (/^date/.test(lower)) return "date"
  if (/^time/.test(lower)) return "time"
  if (/^(inet|cidr)$/.test(lower)) return "inet"
  if (/^(point|int\d+(multi)?range|struct|map|union)/.test(lower)) return "other"
  if (/int|serial|^oid$/.test(lower)) return "integer"
  if (/char|text|clob|string|^name$/.test(lower)) return "text"
  if (/blob|bytea|binary/.test(lower)) return "bytes"
  if (/numeric|decimal|number|money/.test(lower)) return "decimal"
  if (/real|floa|doub/.test(lower)) return "float"
  // A SQLite column takes any value, whatever type its table names.
  return dialect.base === "sqlite" ? "text" : "other"
}

/** The numbers that suit a column, by its name. */
export function numberRange(column: string): [low: number, high: number] {
  const name = plainName(column)
  if (/(^|_)year/.test(name)) return [1990, new Date().getFullYear()]
  if (/(^|_)age$/.test(name)) return [18, 80]
  if (/rating|score|stars/.test(name)) return [1, 5]
  if (/quantity|qty|stock|count/.test(name)) return [1, 100]
  if (/percent|discount/.test(name)) return [0, 90]
  if (/(^|_)lat(itude)?$/.test(name)) return [-90, 90]
  if (/(^|_)(lng|lon|longitude)$/.test(name)) return [-180, 180]
  return [1, 1000]
}

const DAY = 86_400_000
const isoText = (date: Date) => date.toISOString().slice(0, 19).replace("T", " ")

export function momentFor(column: string): Date {
  const born = /birth|born|dob/.test(plainName(column))
  return new Date(Date.now() - (born ? between(20 * 365, 70 * 365) : between(0, 3 * 365)) * DAY - between(0, DAY))
}

export function momentText(kind: "date" | "timestamp", moment: Date, type: string): string {
  if (kind === "date") return isoText(moment).slice(0, 10)
  return isoText(moment) + (/with time zone|tz$/i.test(type) ? "+00" : "")
}

/** The most characters that a column can hold. */
export function textLength({ type }: ObjectColumn): number {
  const length = /char\w*(?:\s+varying)?\s*\((\d+)/i.exec(type)?.[1]
  return length ? Number(length) : /^(character|bpchar)$/i.test(type) ? 1 : Infinity
}
