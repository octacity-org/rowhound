// Prepare work/ for spike #5, on the host with the containers running: the client key (with its file locked down as
// Windows OpenSSH requires), the servers' host keys (for known_hosts), a host key nobody uses (for the "changed host
// key" check), and the askpass helper compiled for this platform.
//
//   bun run prepare.ts
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = import.meta.dir;
const work = join(dir, "work");
mkdirSync(work, { recursive: true });

const key = join(work, "id_ed25519");
// Once locked down, the key can't be overwritten; it is the same key, so keep it.
if (!existsSync(key)) copyFileSync(join(dir, "docker", "keys", "id_ed25519"), key);
if (process.platform === "win32") {
  spawnSync("icacls", [key, "/inheritance:r", "/grant:r", `${process.env.USERNAME}:R`], { stdio: "inherit" });
} else {
  chmodSync(key, 0o600);
}

if (process.env.SPIKE_IN_COMPOSE !== "1") {
  for (const host of ["bastion", "inner"]) {
    const r = spawnSync("docker", ["compose", "-f", join(dir, "docker", "compose.yaml"), "exec", "-T", host, "cat", "/etc/ssh/ssh_host_ed25519_key.pub"], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`could not read the host key of ${host}: ${r.stderr}`);
    writeFileSync(join(work, `${host}_host_key.pub`), r.stdout);
  }
  copyFileSync(join(dir, "docker", "keys", "other_ed25519.pub"), join(work, "other_host_key.pub"));
}

const out = join(work, "askpass");
const build = spawnSync(process.execPath, ["build", "--compile", join(dir, "askpass.ts"), "--outfile", out], { stdio: "inherit" });
if (build.status !== 0) throw new Error("could not compile the askpass helper");
console.log("work/ is ready");
