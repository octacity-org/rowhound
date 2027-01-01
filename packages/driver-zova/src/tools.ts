import { existsSync, rmSync } from "node:fs"
import { resolve } from "node:path"
import { createDriverError } from "@rowhound/driver-api"
import type { StoreRole, ZovaNativeBinding, ZovaNativeDatabase } from "./native.ts"

/** The name that a session's `extras` has these tools under. */
export const ZOVA_TOOLS = "zovaTools"

export const STORE_ROLES: readonly StoreRole[] = ["object", "vector", "graph"]
const DEFAULT_STORE = "default"

export interface ZovaStore {
  readonly role: StoreRole
  readonly name: string
  readonly path: string
  /** The name that SQL uses for the store. */
  readonly schema: string
  readonly missing: boolean
}

export interface ToolContext {
  readonly db: ZovaNativeDatabase
  readonly native: ZovaNativeBinding
  readonly path: string
  readonly readOnly: boolean
  /** All rows of a query, by column name. */
  query(sql: string): Array<Record<string, unknown>>
}

const schemaOf = (role: StoreRole, name: string) =>
  name === DEFAULT_STORE ? `${role}_store` : `${role}_store_${name}`

const CONTENT_TABLE: Record<StoreRole, string> = {
  object: "_zova_objects",
  vector: "_zova_vector_collections",
  graph: "_zova_graphs",
}

const refuse = (message: string): never => {
  throw createDriverError("other", message)
}

/**
 * Zova's own features, which SQL does not reach. Each tool takes one argument that JSON can hold,
 * with bytes as hexadecimal text, and gives a value that a Worker can send.
 */
export function createZovaTools({ db, native, path, readOnly, query }: ToolContext) {
  const mustWrite = () => {
    if (readOnly) refuse("This connection is read-only.")
  }

  function listStores(): ZovaStore[] {
    return db.listStores().map(({ role, name, path }) => ({
      role,
      name,
      path,
      schema: schemaOf(role, name),
      missing: !existsSync(path),
    }))
  }

  /** The kinds of data that the main file holds itself. */
  function kindsInMain(): StoreRole[] {
    return STORE_ROLES.filter((role) => {
      const table = CONTENT_TABLE[role]
      const [known] = query(`SELECT 1 FROM main.sqlite_schema WHERE name = '${table}'`)
      return known !== undefined && query(`SELECT 1 FROM main.${table} LIMIT 1`).length > 0
    })
  }

  function checkNewStore(role: StoreRole, name: string, file: string) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(name)) {
      refuse("A store's name has up to 32 characters, starts with a letter a–z, and has only a–z, 0–9 and _.")
    }
    if (!file.endsWith(".zova")) refuse("The name of a store file must end in .zova")
    const stores = listStores().filter((store) => store.role === role)
    if (stores.some((store) => store.name === name)) refuse(`There is already ${role === "object" ? "an" : "a"} ${role} store named ${name}.`)
    return stores
  }

  function checkAttach(role: StoreRole, name: string, file: string) {
    if (checkNewStore(role, name, file).length === 0 && kindsInMain().includes(role)) {
      refuse(`The main file holds ${role} data. Move it into a store file first.`)
    }
  }

  const checkNewFile = (file: string) => {
    if (existsSync(file)) refuse(`A file already exists at ${file}`)
  }

  return {
    stores: () => ({ stores: listStores(), inMain: kindsInMain() }),

    createStore({ role, path: file, name = DEFAULT_STORE }: { role: StoreRole; path: string; name?: string }) {
      mustWrite()
      checkAttach(role, name, file)
      checkNewFile(file)
      native.createStore(role, file)
      try {
        db.bindStore(role, file, name)
      } catch (error) {
        // Nothing is in it yet.
        for (const end of ["", "-wal", "-shm", "-zwal"]) rmSync(file + end, { force: true })
        throw error
      }
    },

    attachStore({ role, path: file, name = DEFAULT_STORE }: { role: StoreRole; path: string; name?: string }) {
      mustWrite()
      checkAttach(role, name, file)
      if (!existsSync(file)) refuse(`There is no file at ${file}`)
      db.bindStore(role, file, name)
    },

    /** Moves the main file's data of a kind into a new store file. */
    splitStore({ role, path: file, name = DEFAULT_STORE }: { role: StoreRole; path: string; name?: string }) {
      mustWrite()
      checkNewStore(role, name, file)
      checkNewFile(resolve(file))
      return db.splitStore(role, file, name)
    },

    /** Leaves the store's file where it is. No other session may be open, or it cannot be attached again. */
    detachStore({ role, name }: { role: StoreRole; name: string }) {
      mustWrite()
      db.unbindStore(role, name)
    },
  }
}

export type ZovaTools = ReturnType<typeof createZovaTools>
export type ZovaToolArgs<K extends keyof ZovaTools> = Parameters<ZovaTools[K]> extends [infer A] ? A : {}
export type ZovaCall = <K extends keyof ZovaTools>(
  tool: K,
  args: ZovaToolArgs<K>,
) => Promise<Awaited<ReturnType<ZovaTools[K]>>>

/** Calls the tools through a session's extras, as `DriverSession.extra` runs them. */
export function zovaCall(extra: (name: string, text: string) => Promise<unknown>): ZovaCall {
  return (tool, args) => extra(ZOVA_TOOLS, JSON.stringify({ tool, args })) as Promise<any>
}

export async function runZovaTool(tools: ZovaTools, text: string): Promise<unknown> {
  const { tool, args } = JSON.parse(text) as { tool: keyof ZovaTools; args: never }
  if (!Object.hasOwn(tools, tool)) refuse(`Unknown Zova tool: ${tool}`)
  return tools[tool](args)
}
