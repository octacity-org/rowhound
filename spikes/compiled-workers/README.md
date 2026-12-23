# Spike #3: database Workers in a compiled executable

Do Rowhound's database Workers run inside a `bun build --compile` executable?

`checks.ts` drives the real Workers of `driver-sqlite`, `driver-zova` and
`driver-postgres` through `driver-api`, as the app does. On macOS, `boot.js`
runs it in a Worker, because Solo runs the app in one there.

```sh
bun install                # at the repository root
cd spikes/compiled-workers
bun build.ts               # writes dist/checks
SPIKE_PG_URL=postgres://user:password@host:5432/db SPIKE_RESULTS=results.json ./dist/checks
```

Copy the executable somewhere without the checkout before running it. Anything
it still needs from the checkout then fails. Without `SPIKE_PG_URL`, the
PostgreSQL checks are skipped.

## Results

macOS arm64, Bun 1.5.0, PostgreSQL 17, on 2026-12-23. The executable could not
read the checkout's `packages` and `node_modules`. The raw output is in
`results-darwin-arm64.json`. Windows and Linux were not run.

| Check | Result |
| --- | --- |
| A Worker imported with `?worker&inline` runs | yes, for all three drivers |
| Zova's `.node` file is embedded and loads in the Worker | yes, after a fix (below) |
| `bun:sqlite` runs in the Worker | yes |
| 1 million PostgreSQL rows, in batches of 500 | 0.85 s, no measurable memory growth |
| Cancelling a long PostgreSQL query | 11 ms, and the session still works |
| Memory of an idle session | 3.5 MB (SQLite), 1.6 MB (Zova) |
| **Terminating a Worker stuck in SQLite or Zova** | **the query keeps running** |

### Zova's addon

The Worker's code is text inside the app, so Bun does not see the addon it
loads. The executable looked for the file at its path in the checkout, and
Zova would have failed on every other computer. Package builds
(`ROWHOUND_PACKAGE=1`) now embed the file and pass its path to the Workers; see
`packages/app/zova-native.ts`.

### Cancelling SQLite and Zova queries

`Worker.terminate()` does not interrupt a native call. After it:

- the query keeps using one CPU core. It was still running when the check
  stopped watching, 3 seconds later;
- a stuck write also keeps its lock, so the next write to the file fails as
  busy.

Rowhound cancels SQLite and Zova queries this way today. A query that returns
rows as it goes does stop, because the Worker gets control back between
batches. One long step does not: an aggregate, a sort, or a large write.

Whether a file stays consistent when its Worker is terminated during a write
could not be checked, because the write does not stop.

### Sessions per connection

Memory gives no reason to change the current default of 8.
