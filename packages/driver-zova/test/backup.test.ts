import { Database as SqliteDatabase } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadZovaNative } from "../src/native.ts"
import { zovaDriver } from "../src/index.ts"

const bytes = (text: string) => new TextEncoder().encode(text)

test("a backup run in an empty SQLite file makes a Zova database with everything in it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rowhound-backup-zova-"))
  try {
    const source = join(dir, "source.zova")
    // The driver's own type declares only the SQL methods.
    const Native = loadZovaNative().NativeDatabase as any
    const db = Native.create(source)
    db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)")
    db.exec("INSERT INTO notes VALUES (1, 'it''s a note')")
    const object = db.putObject(bytes("object content"))
    db.createVectorCollection("places", { dimensions: 2, metric: "l2", elementType: "f32" })
    db.putVector("places", "home", new Float32Array([0.1, 0.25]))
    db.kvPut(bytes("space"), bytes("key"), bytes("value"))
    db.createGraph("links")
    db.putGraphNode({ graphName: "links", nodeId: "a", kind: "page", targetType: "none" })
    db.close()

    const destinationPath = join(dir, "backup.sql")
    const session = await zovaDriver.connect({ path: source }, {}, { readOnly: true })
    const result = await session.backup!(
      { destinationPath, contents: "all" },
      { onProgress() {}, signal: new AbortController().signal },
    )
    await session.close()
    expect(result).toEqual({ warnings: [] })

    const target = join(dir, "restored.zova")
    const empty = new SqliteDatabase(target)
    empty.exec(readFileSync(destinationPath, "utf8"))
    empty.close()

    const restored = Native.open(target)
    const statement = restored.prepare("SELECT body FROM notes")
    statement.step()
    expect(statement.columnText(0)).toBe("it's a note")
    statement.close()
    expect(new Uint8Array(restored.getObject(object))).toEqual(bytes("object content"))
    expect(restored.getVector("places", "home")).toEqual(Native.open(source).getVector("places", "home"))
    expect(new Uint8Array(restored.kvGet(bytes("space"), bytes("key")))).toEqual(bytes("value"))
    expect(restored.hasGraphNode("links", "a")).toBe(true)
    // It can still be written to.
    restored.putVector("places", "work", new Float32Array([1, 2]))
    restored.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
