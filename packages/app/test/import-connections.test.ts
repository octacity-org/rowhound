import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { postgresDriver } from "@rowhound/driver-postgres"
import {
  findImportableConnections,
  importFromUrl,
  parsePgPass,
  parsePgServiceConf,
  resolvePgPassPath,
  resolvePgServicePaths,
} from "../src/import-connections.ts"

describe("importFromUrl (#20)", () => {
  test("parses a PostgreSQL URL using the matching driver's parseUrl", () => {
    const imported = importFromUrl(
      "postgresql://alice:s3cr3t@db.example.com:5433/prod?sslmode=verify-full",
      [postgresDriver],
    )
    expect(imported.driverId).toBe("postgres")
    expect(imported.config).toMatchObject({
      host: "db.example.com",
      port: "5433",
      user: "alice",
      database: "prod",
      sslmode: "verify-full",
    })
    expect(imported.secrets).toEqual({ password: "s3cr3t" })
  })

  test("throws without leaking password when no driver supports the URL", () => {
    try {
      importFromUrl("unknown://alice:super-secret@host/db", [postgresDriver])
      throw new Error("expected throw")
    } catch (err) {
      expect((err as Error).message).not.toContain("super-secret")
    }
  })
})

describe("parsePgPass and resolvePgPassPath (#20)", () => {
  test("parses entries, unescapes colons and backslashes, ignores comments, and moves passwords to secrets", () => {
    const content = [
      "# comment line",
      "",
      "db.example.com:5432:appdb:alice:pa\\:ss\\\\word",
      "localhost:*:analytics:bob:secret2",
    ].join("\n")

    const entries = parsePgPass(content)
    expect(entries).toHaveLength(2)

    expect(entries[0]).toMatchObject({
      driverId: "postgres",
      config: {
        host: "db.example.com",
        port: "5432",
        database: "appdb",
        user: "alice",
      },
      secrets: { password: "pa:ss\\word" },
    })

    // Wildcard port '*' is omitted from config
    expect(entries[1]?.config.host).toBe("localhost")
    expect(entries[1]?.config.port).toBeUndefined()
    expect(entries[1]?.config.database).toBe("analytics")
    expect(entries[1]?.secrets).toEqual({ password: "secret2" })
  })

  test("resolves platform-specific pgpass paths", () => {
    expect(
      resolvePgPassPath({
        platform: "win32",
        env: { APPDATA: "C:\\Users\\Ada\\AppData\\Roaming" },
        homeDir: "C:\\Users\\Ada",
      }),
    ).toBe("C:\\Users\\Ada\\AppData\\Roaming\\postgresql\\pgpass.conf")

    expect(
      resolvePgPassPath({
        platform: "linux",
        env: {},
        homeDir: "/home/ada",
      }),
    ).toBe("/home/ada/.pgpass")

    expect(
      resolvePgPassPath({
        platform: "darwin",
        env: { PGPASSFILE: "/custom/pgpass" },
        homeDir: "/Users/ada",
      }),
    ).toBe("/custom/pgpass")
  })
})

describe("parsePgServiceConf and resolvePgServicePaths (#20)", () => {
  test("parses INI service sections into PostgreSQL connection configs and secrets", () => {
    const content = `
# Production service
[prod]
host=prod.db.internal
port=5432
dbname=orders
user=readonly
password=top-secret
sslmode=verify-full
sslrootcert=/etc/ssl/ca.crt

[local-sock]
host=/var/run/postgresql
dbname=dev
`
    const services = parsePgServiceConf(content)
    expect(services).toHaveLength(2)

    expect(services[0]).toEqual({
      driverId: "postgres",
      name: "prod",
      config: {
        host: "prod.db.internal",
        port: "5432",
        database: "orders",
        user: "readonly",
        sslmode: "verify-full",
        sslrootcert: "/etc/ssl/ca.crt",
      },
      secrets: { password: "top-secret" },
    })

    expect(services[1]).toEqual({
      driverId: "postgres",
      name: "local-sock",
      config: {
        socketDir: "/var/run/postgresql",
        database: "dev",
      },
      secrets: {},
    })
  })

  test("resolves libpq service file search locations per platform", () => {
    // When PGSERVICEFILE is set, it replaces ~/.pg_service.conf (matching libpq)
    const withEnv = resolvePgServicePaths({
      platform: "linux",
      env: { PGSERVICEFILE: "/tmp/custom.conf", PGSYSCONFDIR: "/etc/pg" },
      homeDir: "/home/ada",
    })
    expect(withEnv[0]).toBe("/tmp/custom.conf")
    expect(withEnv).not.toContain("/home/ada/.pg_service.conf")
    expect(withEnv).toContain("/etc/pg/pg_service.conf")

    const defaultPosix = resolvePgServicePaths({
      platform: "linux",
      env: {},
      homeDir: "/home/ada",
    })
    expect(defaultPosix[0]).toBe("/home/ada/.pg_service.conf")

    const winPaths = resolvePgServicePaths({
      platform: "win32",
      env: { APPDATA: "C:\\Users\\Ada\\AppData\\Roaming" },
      homeDir: "C:\\Users\\Ada",
    })
    expect(winPaths).toContain("C:\\Users\\Ada\\AppData\\Roaming\\postgresql\\.pg_service.conf")
  })
})

describe("finding connections to import (#20)", () => {
  test("lists each file's entries, and marks the ones already saved", () => {
    const home = mkdtempSync(join(tmpdir(), "rowhound-import-"))
    try {
      const ctx = { platform: "linux" as const, env: { PGSYSCONFDIR: join(home, "etc") }, homeDir: home }
      expect(findImportableConnections([], ctx)).toEqual([])
      writeFileSync(join(home, ".pgpass"), "db.example.com:5432:shop:ann:pw\nother:5433:shop:ann:pw\n")
      writeFileSync(join(home, ".pg_service.conf"), "[staging]\nhost=staging\ndbname=shop\nuser=ann\n")
      const saved = {
        id: "c1",
        name: "Shop",
        driverId: "postgres",
        config: { host: "db.example.com", database: "shop", user: "ann", sslmode: "require" },
        readOnly: false,
        confirmWrites: false,
      }
      const found = findImportableConnections([saved], ctx)
      expect(found.map(({ connection, source, alreadySaved }) => [connection.name, source, alreadySaved])).toEqual([
        ["db.example.com/shop", join(home, ".pgpass"), true],
        ["other/shop", join(home, ".pgpass"), false],
        ["staging", join(home, ".pg_service.conf"), false],
      ])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
