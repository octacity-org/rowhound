# Spike #4: check the `postgres` package

Does `postgres` 4.2.0 do what Rowhound's PostgreSQL driver needs, on Bun?
Each check states what Rowhound expects and records what happened.

## Setup

- `docker/compose.yaml` starts three containers:
  - `pg-ssl`: PostgreSQL 17 with TLS, on port 55432. It also has a Unix socket in a shared volume.
  - `pg-nossl`: PostgreSQL 17 without TLS, on port 55433.
  - `pgbouncer`: PgBouncer 1.26.1 in transaction mode, on port 54432. It runs with `max_prepared_statements = 0` and a server pool of 2, so a client's transactions land on different server connections.
- `docker/pg_hba.conf` logs in `certuser` with a client certificate, `md5user` with md5, and everyone else with SCRAM-SHA-256.
- `docker/make-certs.sh` makes the test certificates:
  - a CA;
  - a server certificate for `localhost` and `pg-ssl`, but not `127.0.0.1`, so a host name it doesn't cover can be tried;
  - a client certificate whose PKCS#8 key is encrypted with a passphrase;
  - a second CA that signed nothing.

  The certificates are not committed.

```sh
cd spikes/postgres-package
bun install
mkdir -p docker/certs
docker run --rm --entrypoint sh -v "$PWD/docker/certs:/certs" -v "$PWD/docker/make-certs.sh:/make-certs.sh:ro" alpine/openssl /make-certs.sh
docker compose -f docker/compose.yaml up -d

bun checks.ts                     # on the host; writes results-<platform>.json

# Linux, on the compose network (adds the Unix socket checks):
docker run --rm --network rowhound-spike4_default -v rowhound-spike4_sockets:/sockets -v "$PWD:/src" \
  -e SPIKE_IN_COMPOSE=1 oven/bun:1.4.5 sh -c \
  'mkdir -p /w/docker && cp /src/package.json /src/bun.lock /src/checks.ts /w && cp -r /src/docker/certs /w/docker/ && cd /w && bun install --frozen-lockfile && bun checks.ts && cp results-*.json /src/'
```

`network-drop.ts` is the dropped-network check. It runs in the same kind of
container. Once it prints `ready`, the host runs
`docker network disconnect rowhound-spike4_default rowhound-spike4-pg-ssl-1`
and creates the file `go` in this folder. Afterwards,
`docker network connect --alias pg-ssl rowhound-spike4_default rowhound-spike4-pg-ssl-1`
puts it back. Without `--alias`, the other containers can't resolve `pg-ssl`.

Runs (Bun 1.4.5):

- Windows 11 x64, on the host: 44 checks. The raw output is in
  `results-win32-x64.json`.
- Linux x64, in `oven/bun:1.4.5` on the compose network: 39 checks. The raw
  output is in `results-linux-x64-docker.json`.

Both runs give the same result for every check they share. On Linux the
`verify-ca` URL check connects to `pg-ssl`, a name the certificate covers.
So only the Windows run shows that `verify-ca` from a URL skips the host name
check.

## Results

✓ = as Rowhound needs. ✗ = not.

### SSL modes

Rowhound's `sslmode` maps onto the package's `ssl` option:

- `false` for `disable`;
- the strings `allow`, `prefer` and `require`;
- for `verify-ca`, a `tls.connect` object `{ ca, checkServerIdentity: () => undefined }`. The package has no `verify-ca` by name.
- for `verify-full`, a `tls.connect` object `{ ca }`.

| sslmode | Server with TLS | Server without TLS |
|---|---|---|
| disable | ✓ plain | ✓ plain |
| allow | ✓ encrypted (see below) | ✓ plain |
| prefer | ✓ encrypted | ✓ plain |
| require | ✓ encrypted, certificate not checked | ✓ fails: `SSL_NOT_SUPPORTED` |
| verify-ca, right CA | ✓ encrypted, also with a host name the certificate doesn't cover | |
| verify-ca, wrong CA | ✓ fails: `SELF_SIGNED_CERT_IN_CHAIN` | |
| verify-full, right CA and host | ✓ encrypted | ✓ fails: `SSL_NOT_SUPPORTED` |
| verify-full, host name not in the certificate | ✓ fails: `ERR_TLS_CERT_ALTNAME_INVALID` | |
| verify-full, wrong CA | ✓ fails: `SELF_SIGNED_CERT_IN_CHAIN` | |

- **In a URL**, `sslmode=verify-ca&sslrootcert=<file>` and
  `sslmode=verify-full&sslrootcert=<file>` work as in libpq. The package
  turns `verify-ca` with a CA file into the same `checkServerIdentity` object
  as above. That matters for the URL import (#20).
- **`allow` differs from libpq.** libpq's `allow` tries a plain connection
  first and TLS only if that fails. The package asks for TLS first, as with
  `prefer`. Either way the connection works. If Rowhound shows `allow`, it
  behaves as `prefer`.

### Certificates

- ✓ A custom CA file (as a `Buffer`) works with `verify-full`.
- ✓ A client certificate with an encrypted key logs in with `cert` auth. It
  needs `ssl: { ca, cert, key, passphrase }`.
- ✓ The wrong passphrase fails: `ERR_OSSL_BAD_DECRYPT`.
- ✓ `cert` login without a client certificate fails: `28000`.
- The passphrase can only be given in the `ssl` object. libpq's
  `sslpassword` has no URL equivalent in the package, so the URL import
  can't carry it.

### Unix sockets (Linux)

- ✓ `path: "/sockets/.s.PGSQL.5432"` connects.
- ✓ A URL with the socket directory as the host
  (`postgres://user:pass@%2Fsockets/postgres`) connects.
- macOS was not run.
- Windows has no Unix socket check.

### Login methods

- ✓ SCRAM-SHA-256 with `channel_binding: "require"` over TLS connects. That
  is SCRAM-SHA-256-PLUS: the package refuses `require` when it can't bind.
- ✓ SCRAM-SHA-256 with `channel_binding: "disable"` connects, over TLS and
  without.
- ✓ `channel_binding: "require"` without TLS fails:
  `CHANNEL_BINDING_REQUIRED`.
- ✓ md5 connects.
- ✓ md5 with `channel_binding: "require"` fails: `CHANNEL_BINDING_REQUIRED`.
- ✓ A wrong password fails: `28P01`.

### PgBouncer, transaction mode, `max_prepared_statements = 0`

| `prepare` | 400 parallel parameterised queries | 40 parallel transactions of 5 queries |
|---|---|---|
| `false` | ✓ all ok | ✓ all ok |
| `true` (the default) | all ok | ✗ 19 to 20 of 40 fail: `42P05 prepared statement "…" already exists` |

Outside a transaction, `prepare: true` only seems to work. The package
re-sends a query when its prepared statement is missing or already exists
(`26000`, `42P05`), but not inside a transaction. **So the driver must set
`prepare: false` for a connection through a pooler in transaction mode.** The
package's README says the same.

### Transaction status

The driver needs to know whether a session is idle (`I`), in a transaction
(`T`) or in a failed transaction (`E`), from PostgreSQL's `ReadyForQuery`.

- ✗ **There is no public API for it.** `result.state` holds only `pid` and
  `secret`. The types declare `State.status`, but it is never filled in.
- ✓ The query's internal connection object has it. On a reserved connection
  (`sql.reserve()`), `query.connection.status` read after each step gives
  `I` (`select 1`), `T` (`begin`), `E` (`select 1/0`), `E` (`select 1`) and
  `I` (`rollback`). But this field is undocumented, and not in the types.

See "For @ata-sesli" below.

### Lost connections

| What happened | What the package gives |
|---|---|
| Backend killed (`pg_terminate_backend`) while idle, then a query | `CONNECTION_CLOSED`, cause `57P01` |
| Backend killed during a query | `57P01` ("terminating connection due to administrator command") |
| Network dropped (`docker network disconnect`, Linux), plain query, `query_timeout: 3, cancel_timeout: 2` | `QUERY_TIMEOUT`, cause `CANCEL_UNANSWERED`, after 5 s |
| Network dropped, plain query, `keep_alive: 5` only | still waiting after 120 s |
| ✗ Network dropped, **cursor**, `query_timeout: 3, cancel_timeout: 2` | still waiting after 120 s |
| ✗ Network dropped, **cursor**, `keep_alive: 5` only | still waiting after 120 s |
| Server frozen (`docker pause`, Windows host), plain query, `query_timeout: 3, cancel_timeout: 2` | `QUERY_TIMEOUT`, cause `CANCEL_UNANSWERED`, after 5.7 s |
| Server frozen, plain query, `keep_alive: 5` only | still waiting after 20 s |
| ✗ Server frozen, **cursor**, `query_timeout: 3, cancel_timeout: 2` | still waiting after 20 s |
| ✗ Server frozen, **cursor**, `keep_alive: 5` only | still waiting after 20 s |

The cursor cases read the way the driver in #37 does:
`reserved.unsafe(...).cursor(n)`. The first batch arrives before the network
goes, and the check then waits for the next batch. No further batch arrived in
any case.

A frozen server (`docker pause`) is not the same as a silent network. The
server's processes stop, but its kernel still answers TCP, so keepalive
probes get replies. The Linux `network-drop.ts` run is the silent network.

- There is no single `connection-lost` code. The driver maps these to
  `connection-lost`: `CONNECTION_CLOSED`, `CONNECTION_DESTROYED`, `57P01`,
  and `QUERY_TIMEOUT` with cause `CANCEL_UNANSWERED`.
- **A dropped network is found only by a timeout, and only for a plain
  query.** `keep_alive` sets only the idle time before the first TCP probe.
  With Linux's default probe interval and count, that takes minutes.
  `query_timeout` (with `cancel_timeout`) notices a silent network for a
  plain query.
- ✗ **Nothing in the package notices a dead connection during a cursor.**
  The cursor runs confirm the package's README: `query_timeout` doesn't apply
  to cursors (nor to `listen`). The driver reads every result through a
  cursor, so `query_timeout` doesn't cover its reads. See "For @ata-sesli".
- `query_timeout` limits how long every plain query may run. A value low
  enough to notice a dead network quickly also cancels long legitimate
  queries.
- After a killed backend, a pooled `sql` connects again by itself. The next
  query runs on a new backend. A reserved connection doesn't: its query
  fails, as Rowhound's sessions need, so the tab can show it.

### Streaming and cancel

These ran outside a Worker and outside a compiled executable. #3 covers both.

- ✓ `.cursor(10000)` over 1,000,000 rows: 100 batches, peak RSS 84 MB on
  Windows and 96 MB on Linux. Done in about 1 s.
- ✓ `query.cancel()` on `pg_sleep(30)` after 300 ms: `57014` at 310 ms.
- ✓ An `AbortSignal` aborted mid-cursor, after 50,000 rows: `57014`. The next
  query on the same connection works.

## For @ata-sesli

Two findings need a decision.

**1. Transaction status.** Options:

1. **Read the internal `query.connection.status`.** It works today, but it is
   undocumented and could change in any release. We'd pin the exact version
   and cover it with a test.
2. **Ask upstream for a public field** (for example, filling in the declared
   `State.status`), and use option 1 until it lands.
3. **Track it in the driver from the SQL it sends** (`BEGIN`, `COMMIT`,
   `ROLLBACK`, and errors inside a transaction). This misses statements that
   change the state indirectly, like a `DO` block or a function. And it
   can't tell `E` from `T` without the error's context.

**2. A dead connection during a cursor read is never noticed.** Options:

1. **A timer in the driver.** If a cursor's next batch doesn't arrive within
   a set time, the driver checks the connection, or closes it and reports
   `connection-lost`. A long but healthy batch on a busy server would look
   the same, so the limit can't be short.
2. **Shorter TCP keepalive.** Set the probe interval and count on the socket
   as well as the idle time, so the OS closes a dead connection. The package
   only sets the idle time (`keep_alive`). Rowhound would need its own
   socket or a change upstream.
3. **Ask upstream** for `query_timeout` (or a separate idle-read timeout) to
   apply between cursor batches.
4. **Leave it to the user.** The tab shows the read as still running, and
   the user cancels it. Cancelling sends a cancel request over a new
   connection. When the network is gone that request fails too, so the tab
   would then close the connection. This last part is reasoning, not tested.

Smaller points for the driver, not choices:

- `prepare: false` through a pooler in transaction mode;
- `query_timeout` notices a dropped network for plain queries only, and it
  also limits how long a plain query may run;
- the error codes above all mean `connection-lost`.

## Not covered

- macOS was not run.
- Linux ran in Docker, not on a Linux desktop.
- None of this ran inside a Worker or a `bun build --compile` executable (#3).
