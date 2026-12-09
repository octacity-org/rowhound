// Spike #4: does the `postgres` package (4.2.0) do what the PostgreSQL driver needs, on Bun?
//
// Each check states what Rowhound expects and records what happened. Start the containers first:
//
//   docker compose -f docker/compose.yaml up -d
//   bun checks.ts                    # on the host: Postgres on localhost:55432/55433, PgBouncer on 56432
//
// In a Linux container on the compose network (for the Unix socket check), set SPIKE_IN_COMPOSE=1.
// Results go to results-<platform>.json.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";

const IN_COMPOSE = process.env.SPIKE_IN_COMPOSE === "1";
const SSL = IN_COMPOSE ? { host: "pg-ssl", port: 5432 } : { host: "localhost", port: 55432 };
const NOSSL = IN_COMPOSE ? { host: "pg-nossl", port: 5432 } : { host: "localhost", port: 55433 };
const BOUNCER = IN_COMPOSE ? { host: "pgbouncer", port: 5432 } : { host: "localhost", port: 54432 };
/** An address the server certificate does not name (it names localhost and pg-ssl). */
const SSL_BY_IP = IN_COMPOSE ? null : { host: "127.0.0.1", port: 55432 };
const SOCKET_PATH = "/sockets/.s.PGSQL.5432";
const COMPOSE_FILE = join(import.meta.dir, "docker", "compose.yaml");

const certs = (name: string) => readFileSync(join(import.meta.dir, "docker", "certs", name));
const CA = certs("ca.crt");
const OTHER_CA = certs("other-ca.crt");
const CLIENT_CERT = certs("client.crt");
const CLIENT_KEY = certs("client.key"); // PKCS#8, encrypted with KEY_PASSPHRASE
const KEY_PASSPHRASE = "spike-key-pass";

const SCRAM = { user: "scramuser", pass: "scram-pass", database: "postgres" };
const MD5 = { user: "md5user", pass: "md5-pass", database: "postgres" };
const ADMIN = { user: "postgres", pass: "postgres-pass", database: "postgres" };

type Options = postgres.Options<Record<string, postgres.PostgresType>>;

interface Result {
  group: string;
  check: string;
  expected: "connects" | "fails" | string;
  outcome: string;
  as_expected: boolean | null;
  ms: number;
}

const results: Result[] = [];

function errorText(e: unknown): string {
  const err = e as { code?: string; message?: string; cause?: { code?: string } };
  const cause = err.cause?.code ? ` (cause ${err.cause.code})` : "";
  return `${err.code ?? "error"}: ${err.message ?? String(e)}${cause}`;
}

async function record(
  group: string,
  check: string,
  expected: string,
  run: () => Promise<string>,
  judge?: (outcome: string, ok: boolean) => boolean,
) {
  const started = performance.now();
  let outcome: string;
  let ok: boolean;
  try {
    outcome = await run();
    ok = true;
  } catch (e) {
    outcome = errorText(e);
    ok = false;
  }
  const ms = Math.round(performance.now() - started);
  const asExpected = judge
    ? judge(outcome, ok)
    : expected === "connects"
      ? ok
      : expected === "fails"
        ? !ok
        : null;
  results.push({ group, check, expected, outcome, as_expected: asExpected, ms });
  console.log(`${asExpected === false ? "✗" : asExpected ? "✓" : "·"} [${group}] ${check}: ${outcome} (${ms} ms)`);
}

/** Connect with `options` (or a connection URL), report whether the session is encrypted, and close. */
async function connectAndShow(options: Options | string): Promise<string> {
  const base: Options = { max: 1, connect_timeout: 5, onnotice: () => {} };
  const sql = typeof options === "string" ? postgres(options, base) : postgres({ ...base, ...options });
  try {
    const [row] = await sql`select current_user as who, coalesce((select ssl from pg_stat_ssl where pid = pg_backend_pid()), false) as ssl`;
    return `connected as ${row?.who}, tls=${row?.ssl}`;
  } finally {
    await sql.end({ timeout: 1 });
  }
}

const tlsEncrypted = (outcome: string, ok: boolean) => ok && outcome.includes("tls=true");
const plain = (outcome: string, ok: boolean) => ok && outcome.includes("tls=false");

// ---------------------------------------------------------------------------------------------------------------
// SSL modes. libpq's sslmode as Rowhound will offer it, mapped onto the package's `ssl` option.
// verify-ca has no name in the package: a tls.connect object with the CA and no host name check.
const verifyCa = (ca: Buffer) => ({ ca, checkServerIdentity: () => undefined });
const verifyFull = (ca: Buffer) => ({ ca });

async function sslModes() {
  const g = "sslmode";
  await record(g, "disable, TLS server", "plain connection", () => connectAndShow({ ...SSL, ...SCRAM, ssl: false }), plain);
  await record(g, "allow, TLS server", "connects", () => connectAndShow({ ...SSL, ...SCRAM, ssl: "allow" }));
  await record(g, "prefer, TLS server", "encrypted", () => connectAndShow({ ...SSL, ...SCRAM, ssl: "prefer" }), tlsEncrypted);
  await record(g, "require, TLS server", "encrypted", () => connectAndShow({ ...SSL, ...SCRAM, ssl: "require" }), tlsEncrypted);
  await record(g, "verify-ca, right CA", "encrypted", () => connectAndShow({ ...SSL, ...SCRAM, ssl: verifyCa(CA) }), tlsEncrypted);
  if (SSL_BY_IP) {
    await record(g, "verify-ca, right CA, host name not in the certificate", "encrypted", () =>
      connectAndShow({ ...SSL_BY_IP, ...SCRAM, ssl: verifyCa(CA) }), tlsEncrypted);
  }
  await record(g, "verify-ca, wrong CA", "fails", () => connectAndShow({ ...SSL, ...SCRAM, ssl: verifyCa(OTHER_CA) }));
  await record(g, "verify-full, right CA and host name", "encrypted", () =>
    connectAndShow({ ...SSL, ...SCRAM, ssl: verifyFull(CA) }), tlsEncrypted);
  if (SSL_BY_IP) {
    await record(g, "verify-full, right CA, host name not in the certificate", "fails", () =>
      connectAndShow({ ...SSL_BY_IP, ...SCRAM, ssl: verifyFull(CA) }));
  }
  await record(g, "verify-full, wrong CA", "fails", () => connectAndShow({ ...SSL, ...SCRAM, ssl: verifyFull(OTHER_CA) }));

  // The same through a connection URL, as Rowhound's URL import (#20) would pass it on.
  const caPath = join(import.meta.dir, "docker", "certs", "ca.crt");
  const url = (host: { host: string; port: number }, mode: string) =>
    `postgres://${SCRAM.user}:${SCRAM.pass}@${host.host}:${host.port}/postgres?sslmode=${mode}&sslrootcert=${encodeURIComponent(caPath)}`;
  await record(g, "URL sslmode=verify-ca&sslrootcert", "encrypted", () =>
    connectAndShow(url(SSL_BY_IP ?? SSL, "verify-ca")), tlsEncrypted);
  await record(g, "URL sslmode=verify-full&sslrootcert", "encrypted", () =>
    connectAndShow(url(SSL, "verify-full")), tlsEncrypted);
  if (SSL_BY_IP) {
    await record(g, "URL sslmode=verify-full, host name not in the certificate", "fails", () =>
      connectAndShow(url(SSL_BY_IP, "verify-full")));
  }

  // A server without TLS.
  await record(g, "disable, server without TLS", "plain connection", () => connectAndShow({ ...NOSSL, ...SCRAM, ssl: false }), plain);
  await record(g, "allow, server without TLS", "plain connection", () => connectAndShow({ ...NOSSL, ...SCRAM, ssl: "allow" }), plain);
  await record(g, "prefer, server without TLS", "plain connection", () => connectAndShow({ ...NOSSL, ...SCRAM, ssl: "prefer" }), plain);
  await record(g, "require, server without TLS", "fails", () => connectAndShow({ ...NOSSL, ...SCRAM, ssl: "require" }));
  await record(g, "verify-full, server without TLS", "fails", () => connectAndShow({ ...NOSSL, ...SCRAM, ssl: verifyFull(CA) }));
}

// ---------------------------------------------------------------------------------------------------------------
async function certificates() {
  const g = "certificates";
  await record(g, "custom CA file (verify-full)", "encrypted", () => connectAndShow({ ...SSL, ...SCRAM, ssl: verifyFull(CA) }), tlsEncrypted);
  await record(g, "client certificate, encrypted key with passphrase (cert login)", "connects", () =>
    connectAndShow({
      ...SSL,
      user: "certuser",
      database: "postgres",
      ssl: { ca: CA, cert: CLIENT_CERT, key: CLIENT_KEY, passphrase: KEY_PASSPHRASE },
    }));
  await record(g, "client certificate, encrypted key, wrong passphrase", "fails", () =>
    connectAndShow({
      ...SSL,
      user: "certuser",
      database: "postgres",
      ssl: { ca: CA, cert: CLIENT_CERT, key: CLIENT_KEY, passphrase: "wrong" },
    }));
  await record(g, "cert login without a client certificate", "fails", () =>
    connectAndShow({ ...SSL, user: "certuser", database: "postgres", ssl: verifyFull(CA) }));
}

// ---------------------------------------------------------------------------------------------------------------
async function unixSockets() {
  const g = "unix socket";
  if (!IN_COMPOSE) {
    results.push({ group: g, check: "socket directory", expected: "connects", outcome: "not run on this platform", as_expected: null, ms: 0 });
    console.log(`· [${g}] not run on this platform`);
    return;
  }
  await record(g, "path to the socket file", "connects", () => connectAndShow({ path: SOCKET_PATH, ...ADMIN }));
  await record(g, "URL with the socket directory as host", "connects", () =>
    connectAndShow(`postgres://postgres:postgres-pass@${encodeURIComponent("/sockets")}/postgres`));
}

// ---------------------------------------------------------------------------------------------------------------
async function logins() {
  const g = "login";
  await record(g, "SCRAM-SHA-256 with channel binding required (SCRAM-SHA-256-PLUS over TLS)", "connects", () =>
    connectAndShow({ ...SSL, ...SCRAM, ssl: verifyFull(CA), channel_binding: "require" }));
  await record(g, "SCRAM-SHA-256 with channel binding disabled, over TLS", "connects", () =>
    connectAndShow({ ...SSL, ...SCRAM, ssl: verifyFull(CA), channel_binding: "disable" }));
  await record(g, "SCRAM-SHA-256 without TLS", "connects", () => connectAndShow({ ...NOSSL, ...SCRAM, ssl: false }));
  await record(g, "channel binding required without TLS", "fails", () =>
    connectAndShow({ ...NOSSL, ...SCRAM, ssl: false, channel_binding: "require" }));
  await record(g, "md5", "connects", () => connectAndShow({ ...SSL, ...MD5, ssl: verifyFull(CA) }));
  await record(g, "md5 with channel binding required", "fails", () =>
    connectAndShow({ ...SSL, ...MD5, ssl: verifyFull(CA), channel_binding: "require" }));
  await record(g, "wrong password", "fails", () => connectAndShow({ ...SSL, ...SCRAM, pass: "wrong", ssl: verifyFull(CA) }));
}

// ---------------------------------------------------------------------------------------------------------------
async function pgbouncer() {
  const g = "pgbouncer";
  const run = async (prepare: boolean) => {
    const sql = postgres({ ...BOUNCER, user: "bounceruser", pass: "bouncer-pass", database: "postgres", ssl: false, max: 8, prepare, onnotice: () => {} });
    try {
      let errors = 0;
      let firstError = "";
      const queries = Array.from({ length: 400 }, (_, i) =>
        sql`select ${i}::int + 1 as n, pg_backend_pid() as pid`.then(
          () => {},
          (e) => {
            errors += 1;
            firstError ||= errorText(e);
          },
        ),
      );
      await Promise.all(queries);
      // Transactions: the package retries a missing prepared statement (26000) only outside a transaction.
      let txErrors = 0;
      let firstTxError = "";
      await Promise.all(
        Array.from({ length: 40 }, (_, i) =>
          sql
            .begin(async (tx) => {
              for (let k = 0; k < 5; k++) await tx`select ${i * 10 + k}::int + 1 as n`;
            })
            .catch((e) => {
              txErrors += 1;
              firstTxError ||= errorText(e);
            }),
        ),
      );
      const parts = [
        errors === 0 ? "400 parameterised queries on 8 connections: all ok" : `${errors} of 400 queries failed (first: ${firstError})`,
        txErrors === 0 ? "40 transactions of 5 queries: all ok" : `${txErrors} of 40 transactions failed (first: ${firstTxError})`,
      ];
      if (errors > 0 || txErrors > 0) throw new Error(parts.join("; "));
      return parts.join("; ");
    } finally {
      await sql.end({ timeout: 1 });
    }
  };
  await record(g, "transaction mode, prepare: false", "connects", () => run(false));
  await record(g, "transaction mode, prepare: true (the default)", "fails inside transactions", () => run(true), (_o, ok) => !ok);
}

// ---------------------------------------------------------------------------------------------------------------
async function transactionStatus() {
  const g = "transaction status";
  // Each step's status after it ran: idle, BEGIN, a failed statement, another statement, ROLLBACK.
  const steps = (conn: postgres.ReservedSql) => [
    () => conn`select 1`,
    () => conn.unsafe("begin"),
    () => conn`select 1/0`,
    () => conn.unsafe("select 1"),
    () => conn.unsafe("rollback"),
  ];
  const run = async (read: (q: unknown, result: unknown) => unknown) => {
    const sql = postgres({ ...SSL, ...SCRAM, ssl: verifyFull(CA), max: 1, onnotice: () => {} });
    const conn = await sql.reserve();
    try {
      const seen: string[] = [];
      for (const step of steps(conn)) {
        const q = step();
        const result = await q.catch(() => undefined);
        seen.push(String(read(q, result) ?? "-"));
      }
      return seen.join(", ");
    } finally {
      conn.release();
      await sql.end({ timeout: 1 });
    }
  };
  await record(g, "public API: result.state.status", "I, T, E, E, I", () =>
    run((_q, result) => (result as { state?: { status?: string } } | undefined)?.state?.status), (o) => o === "I, T, E, E, I");
  await record(g, "undocumented: query.connection.status (internal field)", "I, T, E, E, I", () =>
    run((q) => (q as { connection?: { status?: string } }).connection?.status), (o) => o === "I, T, E, E, I");
}

// ---------------------------------------------------------------------------------------------------------------
function docker(...args: string[]) {
  const r = spawnSync("docker", ["compose", "-f", COMPOSE_FILE, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`docker compose ${args.join(" ")}: ${r.stderr}`);
}

async function lostConnections() {
  const g = "lost connection";
  const admin = postgres({ ...SSL, ...ADMIN, ssl: verifyFull(CA), max: 1, onnotice: () => {} });
  try {
    await record(g, "backend killed while idle, then a query", "fails with a connection error", async () => {
      const sql = postgres({ ...SSL, ...SCRAM, ssl: verifyFull(CA), max: 1, onnotice: () => {} });
      const conn = await sql.reserve();
      try {
        const [{ pid }] = await conn`select pg_backend_pid() as pid`;
        await admin`select pg_terminate_backend(${pid})`;
        await Bun.sleep(200);
        await conn`select 1`;
        return "query succeeded";
      } finally {
        conn.release();
        await sql.end({ timeout: 1 });
      }
    }, (_o, ok) => !ok);
    await record(g, "backend killed during a query", "fails with a connection error", async () => {
      const sql = postgres({ ...SSL, ...SCRAM, ssl: verifyFull(CA), max: 1, onnotice: () => {} });
      const conn = await sql.reserve();
      try {
        const [{ pid }] = await conn`select pg_backend_pid() as pid`;
        const running = conn`select pg_sleep(10)`;
        await Bun.sleep(300);
        await admin`select pg_terminate_backend(${pid})`;
        await running;
        return "query succeeded";
      } finally {
        conn.release();
        await sql.end({ timeout: 1 });
      }
    }, (_o, ok) => !ok);
    await record(g, "the pool reconnects after a killed backend", "connects", async () => {
      const sql = postgres({ ...SSL, ...SCRAM, ssl: verifyFull(CA), max: 1, onnotice: () => {} });
      try {
        const [{ pid }] = await sql`select pg_backend_pid() as pid`;
        await admin`select pg_terminate_backend(${pid})`;
        await Bun.sleep(200);
        const first = await sql`select pg_backend_pid() as pid`.then((r) => `ok, pid ${r[0]?.pid}`, errorText);
        const second = await sql`select pg_backend_pid() as pid`.then((r) => `ok, pid ${r[0]?.pid}`, errorText);
        return `killed pid ${pid}; first query after the kill: ${first}; second: ${second}`;
      } finally {
        await sql.end({ timeout: 1 });
      }
    }, (outcome) => outcome.includes("second: ok"));
  } finally {
    await admin.end({ timeout: 1 });
  }

  // A frozen server (docker pause): its processes stop, so no query gets an answer. Its kernel still answers TCP, so this
  // is not a silent network (network-drop.ts covers that, on Linux).
  if (IN_COMPOSE) {
    results.push({ group: g, check: "server frozen", expected: "fails", outcome: "run on the host only (needs docker)", as_expected: null, ms: 0 });
    return;
  }
  await record(g, "server frozen during a query (docker pause), query_timeout 3 s, cancel_timeout 2 s", "fails with a timeout", async () => {
    const sql = postgres({ ...SSL, ...SCRAM, ssl: verifyFull(CA), max: 1, query_timeout: 3, cancel_timeout: 2, onnotice: () => {} });
    try {
      await sql`select 1`;
      docker("pause", "pg-ssl");
      await sql`select 1`;
      return "query succeeded";
    } finally {
      docker("unpause", "pg-ssl");
      await sql.end({ timeout: 1 });
    }
  }, (_o, ok) => !ok);
  await record(g, "server frozen, no query_timeout, keep_alive 5 s", "see outcome (stops after 20 s)", async () => {
    const sql = postgres({ ...SSL, ...SCRAM, ssl: verifyFull(CA), max: 1, keep_alive: 5, onnotice: () => {} });
    try {
      await sql`select 1`;
      docker("pause", "pg-ssl");
      const outcome = await Promise.race([
        sql`select 1`.then(() => "query succeeded", errorText),
        Bun.sleep(20_000).then(() => "still waiting after 20 s"),
      ]);
      return outcome;
    } finally {
      docker("unpause", "pg-ssl");
      await sql.end({ timeout: 1 });
    }
  }, () => true);

  // The same through a cursor, the way the driver (#37) reads every result. The first batch arrives before the pause;
  // the check keeps reading until a read fails or 20 s pass.
  const frozenCursor = async (options: object) => {
    const sql = postgres({ ...SSL, ...SCRAM, ssl: verifyFull(CA), max: 1, onnotice: () => {}, ...options });
    const conn = await sql.reserve();
    try {
      const batches = conn.unsafe("select i from generate_series(1, 1000000) as i").cursor(1000)[Symbol.asyncIterator]();
      await batches.next();
      docker("pause", "pg-ssl");
      let arrived = 0;
      const read = (async () => {
        try {
          while (!(await batches.next()).done) arrived++;
          return "cursor finished";
        } catch (e) {
          return `${errorText(e)}; ${arrived} more batches before it`;
        }
      })();
      return await Promise.race([read, Bun.sleep(20_000).then(() => `still waiting after 20 s; ${arrived} more batches before it`)]);
    } finally {
      docker("unpause", "pg-ssl");
      conn.release();
      await sql.end({ timeout: 1 });
    }
  };
  await record(g, "server frozen during a cursor, query_timeout 3 s, cancel_timeout 2 s", "see outcome (stops after 20 s)", () =>
    frozenCursor({ query_timeout: 3, cancel_timeout: 2 }), () => true);
  await record(g, "server frozen during a cursor, no query_timeout, keep_alive 5 s", "see outcome (stops after 20 s)", () =>
    frozenCursor({ keep_alive: 5 }), () => true);
}

// ---------------------------------------------------------------------------------------------------------------
async function streamingAndCancel() {
  const g = "streaming and cancel";
  await record(g, "1 000 000 rows through .cursor(10 000)", "all rows, bounded memory", async () => {
    const sql = postgres({ ...SSL, ...SCRAM, ssl: verifyFull(CA), max: 1, onnotice: () => {} });
    try {
      let rows = 0;
      let batches = 0;
      let peak = 0;
      await sql`select i, md5(i::text) as h from generate_series(1, 1000000) as i`.cursor(10_000, (batch) => {
        rows += batch.length;
        batches += 1;
        peak = Math.max(peak, process.memoryUsage().rss);
      });
      return `${rows} rows in ${batches} batches, peak RSS ${Math.round(peak / 1e6)} MB`;
    } finally {
      await sql.end({ timeout: 1 });
    }
  }, (outcome) => outcome.startsWith("1000000 rows"));
  await record(g, "cancel a long query (pg_sleep(30)) after 300 ms", "fails with 57014 quickly", async () => {
    const sql = postgres({ ...SSL, ...SCRAM, ssl: verifyFull(CA), max: 1, onnotice: () => {} });
    try {
      const q = sql`select pg_sleep(30)`;
      setTimeout(() => q.cancel(), 300);
      await q;
      return "query finished";
    } finally {
      await sql.end({ timeout: 1 });
    }
  }, (outcome, ok) => !ok && outcome.startsWith("57014"));
  await record(g, "cancel a cursor mid-stream with an AbortSignal", "fails with 57014, connection still usable", async () => {
    const sql = postgres({ ...SSL, ...SCRAM, ssl: verifyFull(CA), max: 1, onnotice: () => {} });
    try {
      const controller = new AbortController();
      let rows = 0;
      const stream = sql`select i from generate_series(1, 1000000) as i`
        .signal(controller.signal)
        .cursor(1000, (batch) => {
          rows += batch.length;
          if (rows >= 50_000) controller.abort();
        });
      const outcome = await stream.then(() => "cursor finished", errorText);
      const after = await sql`select 1 as one`.then(() => "next query ok", errorText);
      return `${outcome} after ${rows} rows; ${after}`;
    } finally {
      await sql.end({ timeout: 1 });
    }
  }, (outcome) => outcome.startsWith("57014") && outcome.includes("next query ok"));
}

// ---------------------------------------------------------------------------------------------------------------
await sslModes();
await certificates();
await unixSockets();
await logins();
await pgbouncer();
await transactionStatus();
await lostConnections();
await streamingAndCancel();

const platform = IN_COMPOSE ? `${process.platform}-${process.arch}-docker` : `${process.platform}-${process.arch}`;
const failed = results.filter((r) => r.as_expected === false);
console.log(`\n${platform}, Bun ${Bun.version}, postgres 4.2.0: ${results.length} checks, ${failed.length} not as expected`);
writeFileSync(
  join(import.meta.dir, `results-${platform}.json`),
  `${JSON.stringify({ platform, bun: Bun.version, results }, null, 2)}\n`,
);
process.exit(0);
