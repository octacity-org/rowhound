// Spike #5: SSH tunnels through the system `ssh`, driven by a program with no terminal.
//
// Every check runs `ssh -N -L 127.0.0.1:<free port>:<target>` as Rowhound would: prompts go through the askpass
// helper (SSH_ASKPASS + SSH_ASKPASS_REQUIRE=force), errors arrive on stderr, and a check counts the tunnel as up once
// ssh logs "Entering interactive session." and a Postgres query through the local port works. With LogLevel=DEBUG1 and
// ExitOnForwardFailure=yes that line comes only after every forward is set up. "Authenticated to" comes before the
// forward, and "Local forwarding listening" is logged even when the port then turns out to be taken.
//
//   bun run prepare.ts               # on the host: keys, known_hosts and the askpass helper in work/
//   bun checks.ts                    # Windows: the built-in OpenSSH client; set SPIKE_SSH to try another
//
// In a Linux container on the compose network, set SPIKE_IN_COMPOSE=1. Results go to results-<platform>.json.
// With SPIKE_DROP_FILE=<path> as well, the dropped-network check runs: it prints "ready for the network drop" and waits
// until the host has taken the bastion off the network and created that file (see the README).
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import postgres from "postgres";

const IN_COMPOSE = process.env.SPIKE_IN_COMPOSE === "1";
const WINDOWS = process.platform === "win32";
const WORK = join(import.meta.dir, "work");
const SSH = process.env.SPIKE_SSH ?? (WINDOWS ? "C:\\Windows\\System32\\OpenSSH\\ssh.exe" : "ssh");
const ASKPASS = join(WORK, WINDOWS ? "askpass.exe" : "askpass");
const KEY = join(WORK, "id_ed25519");
const KNOWN_HOSTS = join(WORK, "known_hosts");
const BASTION = IN_COMPOSE ? { host: "bastion", port: 22 } : { host: "localhost", port: 2222 };
const KNOWN_NAME = BASTION.port === 22 ? BASTION.host : `[${BASTION.host}]:${BASTION.port}`;
const PG_TARGET = "pg:5432";
const COMPOSE_FILE = join(import.meta.dir, "docker", "compose.yaml");

const hostKey = (name: string) => readFileSync(join(WORK, `${name}_host_key.pub`), "utf8").trim().split(" ").slice(0, 2).join(" ");
const knownHosts = (lines: string[]) => writeFileSync(KNOWN_HOSTS, `${lines.join("\n")}\n`);
const goodKnownHosts = () => knownHosts([`${KNOWN_NAME} ${hostKey("bastion")}`, `inner ${hostKey("inner")}`]);

interface Result {
  group: string;
  check: string;
  expected: string;
  outcome: string;
  prompts: string[];
  stderr: string;
  as_expected: boolean | null;
  ms: number;
}
const results: Result[] = [];

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

interface Tunnel {
  child: ChildProcess;
  port: number;
  stderr: () => string;
  prompts: () => string[];
  exited: Promise<number | null>;
}

/** Set by the agent check for its own tunnel only, so the other checks never use the agent. */
let agentSocket: string | undefined;

/** Start `ssh -N -L`; `answers` are what the askpass helper says to which prompt. */
async function startTunnel(args: string[], answers: [string, string][], target = PG_TARGET, port?: number): Promise<Tunnel> {
  const localPort = port ?? (await freePort());
  const log = join(WORK, "askpass.log");
  rmSync(log, { force: true });
  const child = spawn(
    SSH,
    [
      "-N",
      "-L",
      `127.0.0.1:${localPort}:${target}`,
      "-o", "ExitOnForwardFailure=yes",
      "-o", "ServerAliveInterval=2",
      "-o", "ServerAliveCountMax=2",
      "-o", "ConnectTimeout=5",
      "-o", "LogLevel=DEBUG1",
      ...args,
    ],
    {
      env: {
        ...process.env,
        SSH_AUTH_SOCK: agentSocket ?? "",
        SSH_ASKPASS: ASKPASS,
        SSH_ASKPASS_REQUIRE: "force",
        DISPLAY: process.env.DISPLAY ?? ":0",
        ASKPASS_LOG: log,
        ASKPASS_ANSWERS: JSON.stringify(answers),
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let err = "";
  child.stderr?.on("data", (d) => (err += d.toString()));
  const exited = new Promise<number | null>((resolve) => {
    child.on("exit", (code) => resolve(code));
    child.on("error", (e) => {
      err += `spawn error: ${(e as NodeJS.ErrnoException).code} ${e.message}`;
      resolve(-1);
    });
  });
  return {
    child,
    port: localPort,
    stderr: () => err.trim(),
    prompts: () =>
      existsSync(log)
        ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => {
            const p = JSON.parse(l);
            return `${p.prompt.trim()}${p.answered ? "" : " (cancelled)"}`;
          })
        : [],
    exited,
  };
}

const READY = "Entering interactive session.";

/** Wait for READY, then query Postgres through the tunnel. Rejects with what ssh said if it exits first. */
async function waitUp(t: Tunnel, timeoutMs = 15_000): Promise<string> {
  const started = performance.now();
  let code: number | null | undefined;
  t.exited.then((c) => (code = c));
  while (!t.stderr().includes(READY)) {
    if (code !== undefined) throw new Error(`ssh exited (${code}) before the tunnel was up`);
    if (performance.now() - started > timeoutMs) throw new Error(`no "${READY}" within the time limit`);
    await Bun.sleep(50);
  }
  const readyMs = Math.round(performance.now() - started);
  const sql = postgres({ host: "127.0.0.1", port: t.port, user: "postgres", pass: "postgres-pass", database: "postgres", max: 1, connect_timeout: 5, onnotice: () => {} });
  try {
    const [row] = await sql`select inet_server_addr()::text as server`;
    return `up: ready after ${readyMs} ms, query through the tunnel ok (server ${row?.server})`;
  } finally {
    await sql.end({ timeout: 1 });
  }
}

const stop = async (t: Tunnel) => {
  t.child.kill();
  await Promise.race([t.exited, Bun.sleep(3000)]);
};

/** The last lines ssh wrote, without its debug chatter. */
const errLines = (s: string) =>
  s.split(/\r?\n/).filter((l) => l && !/^(Authenticated to|Transferred:|Bytes per second|debug|Connection to .* closed by remote host\.$|Warning: Permanently added)/.test(l) && !l.startsWith("Server accepts key")).slice(-3).join(" | ");

async function check(
  group: string,
  name: string,
  expected: string,
  run: () => Promise<{ outcome: string; tunnel?: Tunnel }>,
  judge: (outcome: string, ok: boolean, prompts: string[]) => boolean,
) {
  const started = performance.now();
  let outcome = "";
  let ok = false;
  let tunnel: Tunnel | undefined;
  try {
    const r = await run();
    outcome = r.outcome;
    tunnel = r.tunnel;
    ok = true;
  } catch (e) {
    const err = e as Error & { tunnel?: Tunnel };
    tunnel = err.tunnel;
    outcome = err.message;
    ok = false;
  }
  const ms = Math.round(performance.now() - started);
  const prompts = tunnel?.prompts() ?? [];
  const stderr = tunnel ? errLines(tunnel.stderr()) : "";
  if (tunnel) await stop(tunnel);
  const asExpected = judge(outcome, ok, prompts);
  results.push({ group, check: name, expected, outcome, prompts, stderr, as_expected: asExpected, ms });
  console.log(`${asExpected ? "✓" : "✗"} [${group}] ${name}: ${outcome}`);
  if (prompts.length) console.log(`    askpass: ${prompts.join(" / ")}`);
  if (stderr && !ok) console.log(`    stderr: ${stderr}`);
}

/** Start a tunnel and wait for it; on failure keep the tunnel on the error for its prompts and stderr. */
async function tunnelUp(args: string[], answers: [string, string][], target?: string, port?: number) {
  const t = await startTunnel(args, answers, target, port);
  try {
    return { outcome: await waitUp(t), tunnel: t };
  } catch (e) {
    await Promise.race([t.exited, Bun.sleep(2000)]);
    const err = e as Error & { tunnel?: Tunnel };
    err.message = `${err.message}${t.stderr() ? `: ${errLines(t.stderr())}` : ""}`;
    err.tunnel = t;
    throw err;
  }
}

const keyArgs = ["-F", WINDOWS ? "NUL" : "/dev/null", "-p", String(BASTION.port), "-i", KEY, "-o", "IdentitiesOnly=yes", "-o", `UserKnownHostsFile=${KNOWN_HOSTS}`, "-o", "GlobalKnownHostsFile=none"];
const atBastion = (user: string) => `${user}@${BASTION.host}`;
const up = (o: string, ok: boolean) => ok && o.startsWith("up:");
const down = (_o: string, ok: boolean) => !ok;
/** Up after exactly `count` prompts, each about `what`. */
const upAfter = (count: number, what: string) => (o: string, ok: boolean, prompts: string[]) =>
  up(o, ok) && prompts.length === count && prompts.every((p) => p.toLowerCase().includes(what));
/** ssh also fails with "Host key verification failed." when it can't ask, so the prompt itself has to be there. */
const askedHostKey = (prompts: string[]) => prompts.some((p) => p.includes("key fingerprint is"));
const downUnasked = (o: string, ok: boolean, prompts: string[]) => down(o, ok) && prompts.length === 0;

/** A config file as ~/.ssh/config would have it: aliases, the key, and a ProxyJump host. */
function writeConfig(): string {
  const path = join(WORK, "ssh_config");
  const q = (p: string) => `"${p}"`;
  writeFileSync(
    path,
    [
      "Host spike-bastion",
      `  HostName ${BASTION.host}`,
      `  Port ${BASTION.port}`,
      "  User keyuser",
      `  IdentityFile ${q(KEY)}`,
      "  IdentitiesOnly yes",
      `  UserKnownHostsFile ${q(KNOWN_HOSTS)}`,
      "  GlobalKnownHostsFile none",
      "Host spike-inner",
      "  HostName inner",
      "  User keyuser",
      "  ProxyJump spike-bastion",
      `  IdentityFile ${q(KEY)}`,
      "  IdentitiesOnly yes",
      `  UserKnownHostsFile ${q(KNOWN_HOSTS)}`,
      "  GlobalKnownHostsFile none",
      "",
    ].join("\n"),
  );
  if (WINDOWS) restrictAcl(path);
  return path;
}

function restrictAcl(path: string) {
  spawnSync("icacls", [path, "/inheritance:r", "/grant:r", `${process.env.USERNAME}:F`], { stdio: "ignore" });
}

// ---------------------------------------------------------------------------------------------------------------
async function logins() {
  const g = "login";
  goodKnownHosts();
  await check(g, "key with a passphrase, passphrase through askpass", "up, one passphrase prompt", () =>
    tunnelUp([...keyArgs, atBastion("keyuser")], [["passphrase", "key-pass"]]), upAfter(1, "passphrase"));
  await check(g, "key with a passphrase, wrong passphrase", "fails", () =>
    tunnelUp([...keyArgs, "-o", "PasswordAuthentication=no", atBastion("keyuser")], [["passphrase", "wrong"]]), down);
  await check(g, "key with a passphrase, user cancels the prompt", "fails", () =>
    tunnelUp([...keyArgs, "-o", "PasswordAuthentication=no", atBastion("keyuser")], []), down);
  await check(g, "password login through askpass", "up, one password prompt", () =>
    tunnelUp([...keyArgs.filter((a) => a !== KEY && a !== "-i"), "-o", "PubkeyAuthentication=no", atBastion("pwuser")], [["password", "ssh-pass"]]), upAfter(1, "password"));
  await check(g, "password login, wrong password", "fails", () =>
    tunnelUp([...keyArgs.filter((a) => a !== KEY && a !== "-i"), "-o", "PubkeyAuthentication=no", "-o", "NumberOfPasswordPrompts=1", atBastion("pwuser")], [["password", "wrong"]]), down);

  if (WINDOWS) {
    // The agent here is the "OpenSSH Authentication Agent" service. Turning it on needs an administrator; the spike
    // reports its state instead of changing it.
    const q = spawnSync("sc.exe", ["qc", "ssh-agent"], { encoding: "utf8" });
    const start = /START_TYPE\s*:\s*\d+\s+(\S+)/.exec(q.stdout)?.[1] ?? "unknown";
    results.push({ group: g, check: "SSH agent", expected: "up, no prompt", outcome: `not run: the ssh-agent service is ${start} on this machine (not changed)`, prompts: [], stderr: "", as_expected: null, ms: 0 });
    console.log(`· [${g}] SSH agent: not run, service ${start}`);
  } else {
    // A fresh agent for this check only, with the key added through the same askpass helper (as ssh-add runs it).
    const agent = spawnSync("ssh-agent", ["-s"], { encoding: "utf8" });
    const sock = /SSH_AUTH_SOCK=([^;]+);/.exec(agent.stdout)?.[1];
    const pid = /SSH_AGENT_PID=(\d+);/.exec(agent.stdout)?.[1];
    const added = spawnSync("ssh-add", [KEY], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, SSH_AUTH_SOCK: sock, SSH_ASKPASS: ASKPASS, SSH_ASKPASS_REQUIRE: "force", DISPLAY: ":0", ASKPASS_ANSWERS: JSON.stringify([["passphrase", "key-pass"]]) },
    });
    agentSocket = sock;
    try {
      await check(g, `SSH agent (ssh-add: ${(added.stderr || added.stdout).trim()}; no -i)`, "up, no prompt", () =>
        tunnelUp(["-F", "/dev/null", "-p", String(BASTION.port), "-o", `UserKnownHostsFile=${KNOWN_HOSTS}`, "-o", "GlobalKnownHostsFile=none", atBastion("keyuser")], []), upAfter(0, ""));
    } finally {
      agentSocket = undefined;
      if (pid) process.kill(Number(pid));
    }
  }

  const config = writeConfig();
  await check(g, "host alias from an ssh config file", "up", () => tunnelUp(["-F", config, "spike-bastion"], [["passphrase", "key-pass"]]), up);
  await check(g, "ProxyJump (bastion, then inner, then Postgres)", "up, a passphrase prompt per hop", () =>
    tunnelUp(["-F", config, "spike-inner"], [["passphrase", "key-pass"]]), upAfter(2, "passphrase"));
}

// ---------------------------------------------------------------------------------------------------------------
async function hostKeys() {
  const g = "host key";
  knownHosts([]);
  await check(g, "unknown host key, user says no", "fails, the question reaches askpass", () =>
    tunnelUp([...keyArgs, atBastion("keyuser")], [["passphrase", "key-pass"], ["fingerprint", "no"]]), (o, ok, prompts) => down(o, ok) && askedHostKey(prompts));
  knownHosts([]);
  await check(g, "unknown host key, user says yes", "up, the question reaches askpass", () =>
    tunnelUp([...keyArgs, atBastion("keyuser")], [["passphrase", "key-pass"], ["fingerprint", "yes"]]), (o, ok, prompts) => up(o, ok) && askedHostKey(prompts));
  const written = readFileSync(KNOWN_HOSTS, "utf8").trim();
  results.push({ group: g, check: "known_hosts after \"yes\"", expected: "the key is added", outcome: written ? `added: ${written.split(" ").slice(0, 2).join(" ")}` : "empty", prompts: [], stderr: "", as_expected: written.length > 0, ms: 0 });
  console.log(`· [${g}] known_hosts after "yes": ${written ? "the key was added" : "empty"}`);
  knownHosts([]);
  await check(g, "unknown host key, StrictHostKeyChecking=yes", "fails without asking", () =>
    tunnelUp([...keyArgs, "-o", "StrictHostKeyChecking=yes", atBastion("keyuser")], [["passphrase", "key-pass"], ["fingerprint", "yes"]]), downUnasked);
  const other = readFileSync(join(WORK, "other_host_key.pub"), "utf8").trim().split(" ").slice(0, 2).join(" ");
  knownHosts([`${KNOWN_NAME} ${other}`]);
  await check(g, "changed host key", "fails without asking", () =>
    tunnelUp([...keyArgs, atBastion("keyuser")], [["passphrase", "key-pass"], ["fingerprint", "yes"], ["continue", "yes"]]), downUnasked);
  goodKnownHosts();
}

// ---------------------------------------------------------------------------------------------------------------
async function readinessAndErrors() {
  const g = "readiness and errors";
  goodKnownHosts();
  await check(g, "unknown SSH host name", "fails at name lookup", () =>
    tunnelUp([...keyArgs, "keyuser@no-such-host.invalid"], [["passphrase", "key-pass"]]), down);
  await check(g, "nothing listening on the SSH port", "fails at connect", () =>
    tunnelUp([...keyArgs.map((a) => (a === String(BASTION.port) ? "2299" : a)), atBastion("keyuser")], [["passphrase", "key-pass"]]), down);
  await check(g, "authentication refused", "fails at login", () =>
    tunnelUp([...keyArgs, "-o", "PasswordAuthentication=no", atBastion("pwuser")], [["passphrase", "key-pass"]]), down);
  const busy = createServer().listen(0, "127.0.0.1");
  await new Promise((r) => busy.once("listening", r));
  const busyPort = (busy.address() as { port: number }).port;
  await check(g, "local port already in use (ExitOnForwardFailure=yes)", "fails at forwarding", () =>
    tunnelUp([...keyArgs, atBastion("keyuser")], [["passphrase", "key-pass"]], PG_TARGET, busyPort), down);
  busy.close();
  await check(g, "forward target that doesn't resolve on the server", "ssh stays up; the query fails", () =>
    tunnelUp([...keyArgs, atBastion("keyuser")], [["passphrase", "key-pass"]], "no-such-db:5432"), down);
}

/**
 * The host takes the bastion off the network, so not even its kernel answers. (A paused bastion's kernel still answers
 * TCP.) The time is measured from when the drop file appears, just after the disconnect.
 */
async function networkDrop(g: string) {
  const file = process.env.SPIKE_DROP_FILE;
  const name = "network dropped (docker network disconnect): ServerAliveInterval 2 × 2";
  if (!file) {
    results.push({ group: g, check: name, expected: "ssh exits within seconds", outcome: "not run: SPIKE_DROP_FILE is not set", prompts: [], stderr: "", as_expected: null, ms: 0 });
    return;
  }
  goodKnownHosts();
  await check(g, name, "ssh exits within seconds", async () => {
    const t = await startTunnel([...keyArgs, atBastion("keyuser")], [["passphrase", "key-pass"]]);
    await waitUp(t);
    console.log("ready for the network drop");
    const waiting = performance.now();
    while (!existsSync(file)) {
      if (performance.now() - waiting > 60_000) throw new Error(`${file} did not appear within 60 s`);
      await Bun.sleep(50);
    }
    const started = performance.now();
    const code = await Promise.race([t.exited, Bun.sleep(30_000).then(() => "still running")]);
    return { outcome: `ssh exited with ${code} after ${Math.round(performance.now() - started)} ms ("${errLines(t.stderr())}")`, tunnel: t };
  }, (o, ok) => ok && !o.includes("still running"));
}

// ---------------------------------------------------------------------------------------------------------------
async function recovery() {
  const g = "recovery";
  if (IN_COMPOSE) {
    results.push({ group: g, check: "bastion restarts, bastion frozen", expected: "", outcome: "run on the host only (needs docker)", prompts: [], stderr: "", as_expected: null, ms: 0 });
    await networkDrop(g);
    return;
  }
  results.push({ group: g, check: "network dropped", expected: "", outcome: "run in the Linux container only", prompts: [], stderr: "", as_expected: null, ms: 0 });
  goodKnownHosts();
  await check(g, "bastion restarts: ssh notices, a new tunnel works", "ssh exits; the next tunnel is up", async () => {
    const t = await startTunnel([...keyArgs, atBastion("keyuser")], [["passphrase", "key-pass"]]);
    await waitUp(t);
    const started = performance.now();
    spawnSync("docker", ["compose", "-f", COMPOSE_FILE, "restart", "-t", "0", "bastion"], { stdio: "ignore" });
    const code = await Promise.race([t.exited, Bun.sleep(20_000).then(() => "still running")]);
    const exitedAfter = Math.round(performance.now() - started);
    const said = errLines(t.stderr());
    await stop(t);
    await Bun.sleep(1000);
    const again = await startTunnel([...keyArgs, atBastion("keyuser")], [["passphrase", "key-pass"]]);
    const second = await waitUp(again).finally(() => stop(again));
    return { outcome: `first ssh exited with ${code} after ${exitedAfter} ms ("${said}"); new tunnel ${second}` };
  }, (o, ok) => ok && o.includes("new tunnel up"));
  await check(g, "bastion frozen (docker pause): ServerAliveInterval 2 × 2", "ssh exits within seconds", async () => {
    const t = await startTunnel([...keyArgs, atBastion("keyuser")], [["passphrase", "key-pass"]]);
    await waitUp(t);
    const started = performance.now();
    spawnSync("docker", ["compose", "-f", COMPOSE_FILE, "pause", "bastion"], { stdio: "ignore" });
    try {
      const code = await Promise.race([t.exited, Bun.sleep(30_000).then(() => "still running")]);
      return { outcome: `ssh exited with ${code} after ${Math.round(performance.now() - started)} ms ("${errLines(t.stderr())}")`, tunnel: t };
    } finally {
      spawnSync("docker", ["compose", "-f", COMPOSE_FILE, "unpause", "bastion"], { stdio: "ignore" });
    }
  }, (o, ok) => ok && !o.includes("still running"));
}

// ---------------------------------------------------------------------------------------------------------------
async function missingSsh() {
  const g = "ssh missing";
  await check(g, "ssh not installed (a path that doesn't exist)", "spawn fails with ENOENT", async () => {
    const child = spawn(WINDOWS ? "C:\\Windows\\System32\\OpenSSH-missing\\ssh.exe" : "/nonexistent/ssh", ["-V"]);
    const outcome = await new Promise<string>((resolve) => {
      child.on("error", (e) => resolve(`spawn error ${(e as NodeJS.ErrnoException).code}`));
      child.on("exit", (c) => resolve(`exited ${c}`));
    });
    if (outcome.includes("ENOENT")) throw new Error(outcome);
    return { outcome };
  }, (o, ok) => !ok && o.includes("ENOENT"));
}

const version = spawnSync(SSH, ["-V"], { encoding: "utf8" });
const sshVersion = `${version.stderr || version.stdout}`.trim();
console.log(`ssh: ${SSH} (${sshVersion})`);
await logins();
await hostKeys();
await readinessAndErrors();
await recovery();
await missingSsh();

const platform = IN_COMPOSE ? `${process.platform}-${process.arch}-docker` : `${process.platform}-${process.arch}`;
const failed = results.filter((r) => r.as_expected === false);
console.log(`\n${platform}, Bun ${Bun.version}, ${sshVersion}: ${results.length} checks, ${failed.length} not as expected`);
writeFileSync(join(import.meta.dir, `results-${platform}.json`), `${JSON.stringify({ platform, bun: Bun.version, ssh: sshVersion, results }, null, 2)}\n`);
process.exit(0);
