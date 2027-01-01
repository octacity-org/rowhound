import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSettingsStore, DEFAULT_SETTINGS, parseLimit } from "../src/settings/settings"

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rowhound-settings-"))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const store = () => createSettingsStore({ configDir: join(dir, "config") })
const write = (value: unknown) => {
  store().save(DEFAULT_SETTINGS)
  writeFileSync(store().filePath, JSON.stringify(value))
}

describe("settings", () => {
  test("without a file the limits are 200,000 rows and 64 MB, loaded 100 rows at a time", () => {
    expect(store().load()).toEqual({ rowsPerPage: 100, maxResultRows: 200_000, maxResultMegabytes: 64 })
  })

  test("saves to settings.json and loads it again", () => {
    const settings = { rowsPerPage: 250, maxResultRows: 1000, maxResultMegabytes: 8 }
    store().save(settings)
    expect(store().load()).toEqual(settings)
    expect(JSON.parse(readFileSync(store().filePath, "utf8"))).toEqual({ version: 1, ...settings })
    expect(readdirSync(join(dir, "config"))).toEqual(["settings.json"])
  })

  test("a missing value gets its default", () => {
    write({ version: 1, maxResultRows: 10 })
    expect(store().load()).toEqual({ rowsPerPage: 100, maxResultRows: 10, maxResultMegabytes: 64 })
  })

  test("rejects a file it cannot use, and does not overwrite it", () => {
    for (const bad of [
      { version: 1, maxResultRows: 0 },
      { version: 1, rowsPerPage: 0 },
      { version: 1, maxResultMegabytes: "64" },
      { version: 2 },
      "{",
      "null",
    ]) {
      rmSync(join(dir, "config"), { recursive: true, force: true })
      store().save(DEFAULT_SETTINGS)
      const text = typeof bad === "string" ? bad : JSON.stringify(bad)
      writeFileSync(store().filePath, text)
      expect(() => store().load()).toThrow("settings.json")
      expect(() => store().save(DEFAULT_SETTINGS)).toThrow("settings.json")
      expect(readFileSync(store().filePath, "utf8")).toBe(text)
    }
  })

  test("a limit is a whole number of at least 1", () => {
    expect(parseLimit(" 5000 ")).toBe(5000)
    for (const text of ["", "0", "-1", "1.5", "1e3", "abc", "99999999999999999999"]) {
      expect(parseLimit(text)).toBeNull()
    }
  })
})
