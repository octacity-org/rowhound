// Spike #4, dropped network: run in a container on the compose network (SPIKE_IN_COMPOSE=1). It connects, says
// "ready", and the host then takes pg-ssl off the network (docker network disconnect) and creates the file "go". Each case
// reports what the next read gives, and when.
//
// Two kinds of read: a plain query, and a cursor the way the driver (#37) reads every result
// (reserved.unsafe(...).cursor(n)). The cursor has read its first batch before the network goes; the check waits for
// the next one. The package's README says query_timeout doesn't apply to cursors.
import { existsSync, readFileSync } from "node:fs";
import postgres from "postgres";

const ca = readFileSync("docker/certs/ca.crt");
const base = { host: "pg-ssl", port: 5432, user: "scramuser", pass: "scram-pass", database: "postgres", ssl: { ca }, max: 1, onnotice: () => {} };
const withTimeout = { ...base, query_timeout: 3, cancel_timeout: 2 };
const keepAliveOnly = { ...base, keep_alive: 5 };

type Next = () => Promise<string>;
const describe = (e: any) => `${e.code}${e.cause?.code ? ` (cause ${e.cause.code})` : ""}`;

async function plainQuery(options: object): Promise<Next> {
  const sql = postgres(options);
  await sql`select 1`;
  return () => sql`select 1`.then(() => "query succeeded", describe);
}

async function cursor(options: object): Promise<Next> {
  const sql = postgres(options);
  const conn = await sql.reserve();
  const batches = conn.unsafe("select i from generate_series(1, 1000000) as i").cursor(1000)[Symbol.asyncIterator]();
  await batches.next(); // the first batch arrives before the network goes
  // Keep reading: a batch the package had already asked for may still arrive, so count those and wait for the first
  // read that can't.
  return async () => {
    let arrived = 0;
    try {
      while (!(await batches.next()).done) arrived++;
      return "cursor finished";
    } catch (e) {
      return `${describe(e)}, ${arrived} more batches before it`;
    }
  };
}

const cases: Record<string, Next> = {
  "plain query, query_timeout 3 s + cancel_timeout 2 s": await plainQuery(withTimeout),
  "plain query, keep_alive 5 s only": await plainQuery(keepAliveOnly),
  "cursor, query_timeout 3 s + cancel_timeout 2 s": await cursor(withTimeout),
  "cursor, keep_alive 5 s only": await cursor(keepAliveOnly),
};
console.log("ready");
// The host creates /src/go once the network is gone.
while (!existsSync("/src/go")) await Bun.sleep(200);
const started = performance.now();
await Promise.all(
  Object.entries(cases).map(async ([name, next]) => {
    const outcome = await Promise.race([next(), Bun.sleep(120_000).then(() => "still waiting")]);
    console.log(`${name}: ${outcome} after ${Math.round((performance.now() - started) / 1000)} s`);
  }),
);
process.exit(0);
