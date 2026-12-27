# Spike #5: SSH tunnels through the system `ssh`

Can a desktop app with no terminal drive the system `ssh` for a tunnel? Every
check runs the tunnel the way Rowhound would:

```
ssh -N -L 127.0.0.1:<free port>:pg:5432 -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=2 -o ServerAliveCountMax=2 -o ConnectTimeout=5 -o LogLevel=DEBUG1 ...
```

- **Prompts:** every prompt goes through an askpass helper
  (`SSH_ASKPASS=<helper>`, `SSH_ASKPASS_REQUIRE=force`).
  - `askpass.ts` stands in for the one Rowhound would ship. It is compiled
    with `bun build --compile`.
  - It records each prompt and answers from a list the check gives it.
  - If no answer matches, it exits 1, which `ssh` takes as "cancelled".
- **Errors:** they come from `ssh`'s stderr.
- **When a tunnel counts as up:** a Postgres query through the local port
  must work.

## Setup

`docker/compose.yaml` starts three containers:

- `bastion`: an OpenSSH server (Alpine), the only one reachable from the
  host, on port 2222.
- `inner`: a second OpenSSH server, reachable only through `bastion`. It is
  for `ProxyJump`.
- `pg`: PostgreSQL 17, on an internal network that no host port reaches.

On both SSH servers:

- `keyuser` logs in with an ed25519 key whose passphrase is `key-pass`.
- `pwuser` logs in with a password.
- sshd's `PerSourcePenalties` is turned off. Otherwise the deliberately
  failed logins get the host refused at the banner for the checks that
  follow.

```sh
cd spikes/ssh-tunnels
bun install
mkdir -p docker/keys
ssh-keygen -q -t ed25519 -N key-pass -C spike-key -f docker/keys/id_ed25519
ssh-keygen -q -t ed25519 -N "" -C other-key -f docker/keys/other_ed25519
cp docker/keys/id_ed25519.pub docker/keys/authorized_keys
docker compose -f docker/compose.yaml up -d --build
bun run prepare.ts     # work/: the key (ACL locked on Windows), host keys, the askpass helper
bun checks.ts          # Windows: C:\Windows\System32\OpenSSH\ssh.exe; SPIKE_SSH=... for another ssh
```

To run on Linux, use a container on the `rowhound-spike5_edge` network, with
`openssh-client` installed and `SPIKE_IN_COMPOSE=1`. Copy in `work/*_host_key.pub`
and `docker/keys/` too (see `results-linux-x64-docker.json`).

The dropped-network check runs only there, and needs the host's help. Set
`SPIKE_DROP_FILE` to a path in a folder shared with the host. When the run
prints `ready for the network drop`, run
`docker network disconnect rowhound-spike5_edge rowhound-spike5-bastion-1` on
the host and create that file. Afterwards,
`docker network connect --alias bastion rowhound-spike5_edge rowhound-spike5-bastion-1`
puts the bastion back.

The keys and `work/` are not committed.

**Runs** (Bun 1.5.0):

- Windows 11 x64, built-in client `OpenSSH_for_Windows_9.5p2`: 22 checks, 2 of
  them not run (the SSH agent and the dropped network).
- Linux x64, `oven/bun:1.5.0` with `OpenSSH_10.0p2` (Debian): 21 checks, 1 of
  them not run (the bastion restarting or frozen).

Every check that ran behaved as Rowhound needs. Where a check expects a
question, or expects none, it also looks at the prompts askpass got. `ssh`
fails with `Host key verification failed.` when it can't ask at all too, so
the failure alone doesn't show that the user was asked.

The raw results are in `results-win32-x64.json` and
`results-linux-x64-docker.json`.

## Results

### Login methods

| Check | Windows | Linux | Prompts askpass got |
|---|---|---|---|
| Key with a passphrase | ✓ up | ✓ up | `Enter passphrase for key '<path>':` |
| Wrong passphrase | ✓ fails: `Permission denied (publickey,password).` | ✓ same | the same prompt, 3 times |
| User cancels the passphrase prompt | ✓ fails, same message | ✓ same | one prompt, cancelled |
| Password login | ✓ up | ✓ up | `pwuser@<host>'s password:` |
| Wrong password | ✓ fails: `Permission denied` | ✓ same | one prompt (`NumberOfPasswordPrompts=1`) |
| SSH agent | not run (see below) | ✓ up | none: the key was added with `ssh-add`, through the same askpass |
| Host alias from a config file | ✓ up | ✓ up | passphrase |
| `ProxyJump` (bastion, then inner, then Postgres) | ✓ up | ✓ up | passphrase, once per hop |

- **The Windows agent was not run.** The agent there is the "OpenSSH
  Authentication Agent" service, and on this machine it is `DISABLED`, the
  Windows default. Turning it on needs an administrator, so the spike reports
  its state and doesn't change it.
- **The config file check used `-F <file>`**, so the user's own
  `~/.ssh/config` wasn't touched. Rowhound would leave `-F` out, so that
  `ssh` reads `~/.ssh/config` as it is.
- On Windows the config file and the key must be readable only by their
  owner. Windows OpenSSH checks the file ACLs, and `prepare.ts` sets them with
  `icacls`.

### Host keys

| Check | Windows | Linux |
|---|---|---|
| Unknown host key, the user says no | ✓ fails: `Host key verification failed.` | ✓ same |
| Unknown host key, the user says yes | ✓ up, and the key is added to the known_hosts file in use | ✓ same |
| Unknown host key, `StrictHostKeyChecking=yes` | ✓ fails without asking: `No ED25519 host key is known for …` | ✓ same |
| Changed host key | ✓ fails: `Host key for … has changed and you have requested strict checking.` Nothing is asked. | ✓ same |

- **The host-key question does go through askpass, on both platforms.**
  The prompt has three lines:
  - `The authenticity of host '…' can't be established.`
  - `ED25519 key fingerprint is SHA256:…`
  - `Are you sure you want to continue connecting (yes/no/[fingerprint])?`

  So Rowhound can show the fingerprint and pass on the user's answer. It
  never needs to accept silently.
- **A changed key is never accepted.** `ssh` stops before asking anything.

### Readiness and errors by step

`ssh` gives no "ready" message by default. What the logs show:

- `Authenticated to …` (at `LogLevel=VERBOSE`) comes **before** the forward
  is set up.
- `Local forwarding listening on 127.0.0.1 port N` (at `DEBUG1`) is logged
  **even when the port then turns out to be taken.**
- `Entering interactive session.` (at `DEBUG1`) comes only after every
  forward is set up. With `ExitOnForwardFailure=yes` it never comes when a
  forward fails. **That is the reliable signal.** From the start of `ssh` to
  that line took 200–350 ms with a key, and 400–900 ms through `ProxyJump`.
  On Windows, the first tunnel after compiling the askpass helper took 6 s. Why
  was not looked into.
- Connecting to the local port isn't a reliable signal either. If another
  program holds the port, the connection reaches that program.

| Step that fails | Windows stderr | Linux stderr |
|---|---|---|
| Name lookup | `ssh: Could not resolve hostname …: <OS message, in the system language>` | `…: Name or service not known` |
| Connect | `banner exchange: Connection to UNKNOWN port -1: Connection refused` | `ssh: connect to host bastion port 2299: Connection refused` |
| Login | `<user>@<host>: Permission denied (publickey,password).` | same |
| Local forward (port taken) | `bind [127.0.0.1]:N: Permission denied` … `Could not request local forwarding.` | `bind …: Address already in use` … `Could not request local forwarding.` |
| Forward target (the server can't reach it) | `ssh` stays up; each connection through the tunnel is reset, and stderr says `channel N: open failed: connect failed: Name does not resolve` | same |

All of these end with exit code 255, except the forward target, which leaves
`ssh` running.

The messages differ between the two clients, and the name lookup message is
in the system language on Windows. So Rowhound has to find the step from the
stable parts: `Could not resolve hostname`, `Connection refused`,
`Permission denied`, `Could not request local forwarding`, `open failed`.

### Recovery

All ran with `ServerAliveInterval=2` and `ServerAliveCountMax=2`.

- **Bastion restarted** (`docker compose restart -t 0`, Windows): `ssh` exited
  with 255 after 1.7 s. A new `ssh`, started 1 s later, came up.
- **Bastion frozen** (`docker compose pause`, Windows): `ssh` exited with 255
  after 5.6 s: `Timeout, server localhost not responding.` The bastion's
  processes stop, but its kernel still answers TCP, so this is not a silent
  network.
- **Network dropped** (`docker network disconnect`, Linux): `ssh` exited with
  255 after 3.7 s: `Timeout, server bastion not responding.` Here nothing
  answers. The time counts from just after the disconnect.
- So Rowhound notices a dropped tunnel when `ssh` exits, and recovers by
  starting `ssh` again.

### `ssh` missing

✓ Spawning an `ssh` that doesn't exist fails at once with `ENOENT`, on both
platforms. Rowhound can catch that and show how to install the client. On
Windows the OpenSSH client is an optional feature: **Settings → System →
Optional features → OpenSSH Client**, or
`Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0` in an
administrator PowerShell.

The check spawns a path that doesn't exist. The client was not uninstalled
from this machine.

## macOS, with the packaged app as the helper

Run on macOS 15 (arm64) with the built-in `OpenSSH_9.9p2`, Bun 1.5.0, from a
script outside this folder. The server was an existing Linux machine on a
private network, not the containers above, so nothing was set up or changed on
it. The helper was the packaged `Rowhound.app` executable itself.

**How one executable does both jobs.** A small entry file runs before Solo's
own. If Rowhound's variable for the helper is set in the environment, it sends
the prompt to the running Rowhound over a local socket, prints the answer and
exits. Otherwise it imports Solo's entry and the app starts as usual.

| Check | Result |
|---|---|
| Helper answers a prompt | ✓ about 20 ms (0.8 s on the very first start) |
| Helper opens a window or a Dock entry | ✓ neither, also while it waits for an answer |
| Helper is cancelled, or Rowhound is gone | ✓ exits 1 |
| Normal start of the same executable | ✓ the app starts and creates its window |
| Unknown host key, the user says no | ✓ fails: `Host key verification failed.` |
| Unknown host key, the user says yes | ✓ up, the key is saved, data came through the tunnel |
| Known host key | ✓ up, nothing asked |
| Changed host key | ✓ refused, nothing asked, the known_hosts file is unchanged |
| Local port taken | ✓ `ssh` exits, and `Entering interactive session.` never comes |
| Password question | ✓ reaches the helper. `ssh` was then stopped, so no password was sent |
| Passphrase of a key (`ssh-keygen -y`, local) | ✓ unlocks with the right one, fails when cancelled |

Not run on macOS: a completed password login, a one-time code, `ProxyJump`,
and recovery after a drop.

## For @ata-sesli

**Decided in #52** (`packages/driver-api/src/ssh.ts`): 1(a), 2(a), and for 3,
Rowhound says so when a login fails and the Windows agent service isn't
running. The options are kept here for the record.

1. **How to tell the tunnel is up.** Options:
   - (a) Run `ssh` at `LogLevel=DEBUG1` and wait for
     `Entering interactive session.` It is reliable on both clients, but it
     parses debug output, and the debug lines fill stderr.
   - (b) Wait for `Authenticated to` (`VERBOSE`), then a short grace period
     to see whether `ssh` exits. Less output, but it is a race.
   - (c) `ssh -f` with `ExitOnForwardFailure=yes`. It goes to the background
     only once the forwards are up. But Windows OpenSSH can't fork, and
     Rowhound would lose the child process it manages.
2. **Writing to known_hosts.** When the user answers "yes", `ssh` writes the
   key to the first `UserKnownHostsFile`. Options:
   - (a) Let it write to the user's `~/.ssh/known_hosts`, as a terminal would.
   - (b) Pass Rowhound's own file first and the user's file second
     (`UserKnownHostsFile "<rowhound>/known_hosts" ~/.ssh/known_hosts`). Keys
     the user already trusts still work, and new ones go to Rowhound's file.
   - (c) `StrictHostKeyChecking=yes`, with Rowhound showing the fingerprint
     from the error and adding the key itself.
3. **The Windows agent.** The agent service is disabled by default. Either
   Rowhound says so when the agent isn't reachable, or it leaves the agent to
   the user's own setup and says nothing.

## Not covered

- macOS ran only the checks listed in its own section.
- Linux ran in Docker, not on a Linux desktop. A restarted and a frozen
  bastion were not tried there, since those need `docker` on the host.
- The dropped network was not tried with the Windows client. Its connection
  to the containers goes through Docker Desktop, which would probably keep
  answering TCP after the disconnect.
- On Windows and Linux, none of this ran inside the compiled Rowhound
  executable. Only the askpass helper was compiled. On macOS the packaged app
  was the helper, but a script started `ssh`.
- The Windows SSH agent was not run (the service is disabled; see above).
