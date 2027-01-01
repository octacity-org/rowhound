import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { zovaDriver } from "../src/index.ts"

test("runs a file, and explains why a whole Zova backup needs a file of its own", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rowhound-import-zova-"))
  const control = { onProgress() {}, signal: new AbortController().signal }
  try {
    const path = join(dir, "a.zova")
    const sourcePath = join(dir, "script.sql")
    await zovaDriver.createDatabase!(path)
    const use = async <T>(work: (session: Awaited<ReturnType<typeof zovaDriver.connect>>) => Promise<T>) => {
      const session = await zovaDriver.connect({ path, readOnly: "false" }, {}, { readOnly: false })
      try {
        return await work(session)
      } finally {
        await session.close()
      }
    }
    const count = () => use((session) => session.execute("SELECT count(*) FROM a").fetch(1))

    writeFileSync(sourcePath, "CREATE TABLE a (x UNIQUE);\nINSERT INTO a VALUES (1);")
    expect(await use((session) => session.import!({ sourcePath, onError: "undo" }, control))).toEqual({
      statements: 2,
      warnings: [],
    })
    writeFileSync(sourcePath, "INSERT INTO a VALUES (2);\nINSERT INTO a VALUES (1);")
    await expect(use((session) => session.import!({ sourcePath, onError: "undo" }, control))).rejects.toMatchObject({
      message: expect.stringMatching(/^Line 2: .*UNIQUE.* Nothing was imported\.$/),
    })
    expect(await count()).toEqual([[{ kind: "integer", value: 1 }]])

    await use((session) => session.backup!({ destinationPath: sourcePath, contents: "all" }, control))
    await expect(use((session) => session.import!({ sourcePath, onError: "undo" }, control))).rejects.toEqual({
      kind: "other",
      message:
        "This file is a backup of a whole Zova database, so it cannot go into one that exists. Create a SQLite database file whose name ends in .zova, import the backup there, disconnect, then open that file as Zova.",
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
