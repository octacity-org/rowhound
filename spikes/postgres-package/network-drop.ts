// Spike #4, dropped network: run in a container on the compose network (SPIKE_IN_COMPOSE=1). It connects, says
// "ready", and the host then takes pg-ssl off the network (docker network disconnect) and creates the file "go". Each case reports what the
// next query gives, and when.
import { readFileSync } from "node:fs";
import postgres from "postgres";

const ca = readFileSync("docker/certs/ca.crt");
const base = { host: "pg-ssl", port: 5432, user: "scramuser", pass: "scram-pass", database: "postgres", ssl: { ca }, max: 1, onnotice: () => {} };
const cases = {
  query_timeout: postgres({ ...base, query_timeout: 3, cancel_timeout: 2 }),
  keep_alive_only: postgres({ ...base, keep_alive: 5 }),
};
for (const sql of Object.values(cases)) await sql`select 1`;
console.log("ready");
// The host creates /src/go once the network is gone.
const { existsSync } = await import("node:fs");
while (!existsSync("/src/go")) await Bun.sleep(200);
const started = performance.now();
await Promise.all(
  Object.entries(cases).map(async ([name, sql]) => {
    const outcome = await Promise.race([
      sql`select 1`.then(() => "query succeeded", (e) => `${e.code}${e.cause?.code ? ` (cause ${e.cause.code})` : ""}`),
      Bun.sleep(120_000).then(() => "still waiting after 120 s"),
    ]);
    console.log(`${name}: ${outcome} after ${Math.round((performance.now() - started) / 1000)} s`);
  }),
);
process.exit(0);
