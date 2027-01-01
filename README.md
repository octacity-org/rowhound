# Rowhound

A native desktop database client for PostgreSQL, SQLite, DuckDB and Zova, built
on [Solo](https://github.com/octacity-org/solo) (TypeScript and Solid over GPUI).
It is in early development; see the
[v1 roadmap](https://github.com/octacity-org/rowhound/issues/1).

![A query and its results on a read-only production connection, in dark mode](screenshots/query-dark.webp)

## Screenshots

These use sample data. The app follows the system's light or dark appearance.

Two statements run together, each with its own result tab:

![Query results in light mode](screenshots/results-light.webp)

The start screen:

![The start screen in dark mode, with saved connections in the sidebar](screenshots/welcome-dark.webp)

Editing a PostgreSQL connection:

![The connection form in light mode](screenshots/connection-form-light.webp)

## Install

Packages are for macOS (Apple silicon), Linux (x64) and Windows (x64), and are
published only on
[GitHub Releases](https://github.com/octacity-org/rowhound/releases).
macOS has had the most testing so far; the remaining Windows and Linux checks
are in [issue 51](https://github.com/octacity-org/rowhound/issues/51).

**macOS and Linux:**

```sh
curl -fsSL https://raw.githubusercontent.com/octacity-org/rowhound/main/scripts/install.sh | bash
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/octacity-org/rowhound/main/scripts/install.ps1 | iex
```

The script downloads the latest release, checks its SHA-256 and installs it for
you. Run it again to update. On macOS, Rowhound goes to Applications; on Linux,
to `~/.local/bin` and your desktop's app menu; on Windows, to
`%LOCALAPPDATA%\Programs\Rowhound` and the Start menu. On Linux, Rowhound needs
glibc 2.35 or newer; `ldd --version` shows yours.

The packages are not signed by a registered developer. macOS and Windows warn
about that when you download one with a browser, but should not after the script.
Windows 11 with Smart App Control turned on can block an unsigned app either way.

### Install by hand

Download the package from the releases page.

**macOS.** Open the `.dmg` and drag Rowhound to Applications. macOS blocks the
first start. Open System Settings, then Privacy & Security, and choose
**Open Anyway** next to the message about Rowhound.

**Linux.** Extract the `.tar.gz`. It holds the `rowhound` executable, a
`.desktop` file and an icon. You can run the executable from any folder. To add
Rowhound to your desktop's app menu, run this in the extracted folder:

```sh
install -Dm755 rowhound ~/.local/bin/rowhound
install -Dm644 org.octacity.rowhound.desktop -t ~/.local/share/applications
install -Dm644 org.octacity.rowhound.png -t ~/.local/share/icons/hicolor/512x512/apps
```

`~/.local/bin` must be on your desktop session's `PATH`.

**Windows.** Run the `.exe`; there is no installer. If Windows shows "Windows
protected your PC", choose **More info**, then **Run anyway**.

## Build from source

Requirements: Bun 1.5.0.

```sh
git clone https://github.com/octacity-org/rowhound.git
cd rowhound
bun install                         # also downloads Solo's native addon
bun run start                       # builds the app and opens its window
```

`bun run dev` runs the app with `solo dev`, which rebuilds it on changes.

Solo is not on npm. Rowhound uses its
[`v0.9.0` release](https://github.com/octacity-org/solo/releases/tag/v0.9.0):
the `@solo/solid` and `@solo/native` tarballs are in `vendor/`, and
`bun install` runs `scripts/fetch-solo-native.ts`, which downloads this
platform's native addon from the same release, checks its SHA-256 and puts it
beside the `@solo/native` loader in `node_modules`. It fetches the addon with
the automation server, which development and tests use.

`bun run package` builds the package for the platform it runs on and writes it
to `dist/`. It uses Solo's addon without the automation server.

To release, set `version` in `packages/app/package.json`, merge that, and push
the tag `v<version>`. The workflows in `.github/workflows` are generated from
`workflow.py` with [OmniShip](https://github.com/octacity-org/omniship); run
`omniship generate` after changing it.

## SSH tunnels

A connection can go through an SSH server. Rowhound runs your system's `ssh`, so
your SSH config, keys, agent and jump hosts work as they do in a terminal. What
`ssh` asks, such as whether to trust a new server or what your password is,
appears in a Rowhound dialog. If you accept a new server, its key is saved in
your `known_hosts` file. A server whose key has changed is always refused.

## Open a table

Double-click a table in the sidebar or in an ER diagram to see its rows, newest
first. Rowhound loads 100 rows, and 100 more each time you scroll to the end;
**Settings → Rows to load at a time** changes that for all results. Newest means
the latest creation time if the table has one, otherwise another time or the
highest key. The query is in the tab, so you can change it.

## Right-click menus

Right-click a saved connection to connect, disconnect, edit, duplicate or delete
it. The same menu backs up its database, imports SQL into it, generates data and
shows its ER diagram; Rowhound connects first if needed. Folders, query tabs, the
SQL editor, results, the query history, diagrams and the Zova lists have menus
too.

## Back up to SQL

**File → Back Up to SQL…** writes the connected database to one `.sql` file: its
structure, its rows, or both. To back up one schema or table, right-click it in
the sidebar. If something cannot be in the file, Rowhound says so when it
finishes.

- **PostgreSQL** backups are written by `pg_dump`, which has to be installed on
  your computer and be at least as new as the server.
- **Zova:** the backup does not hold the data in separate store files, and
  Rowhound names the files that it leaves out. Copy those yourself.
- **Zova:** to restore, import the file into an empty SQLite file whose name ends
  in `.zova`, disconnect from it, then open it as Zova.

## Import from SQL

**File → Import from SQL…** runs an `.sql` file, such as a backup, in the
connected database. If a statement fails, Rowhound names its line and either
undoes the whole import or keeps what ran before it; you choose before it starts.
Read-only connections cannot import.

- **PostgreSQL:** plain files from `pg_dump` work, and `psql` is not needed.
  Files that use other `psql` commands, such as `\connect`, stop with an error.
- **Zova:** a backup of a whole Zova database cannot go into one that exists.
  Import it into an empty SQLite file, as described above, and open that as Zova.

## ER diagrams

**View → ER Diagram** draws the tables of a schema and the foreign keys between
them. You can also right-click a schema in the sidebar and choose **Show
diagram**. Rowhound places the tables, and you can drag them elsewhere. Drag the
background or scroll to move around, and hold Cmd or Ctrl while scrolling to
zoom.

- Click a table to see its row count, newest rows, columns, indexes and rules in
  the panel. Tables it is not linked to fade. Click a linked table in the panel
  to go there.
- Double-click a table to open it.
- Point at a link to see which columns it joins.
- Press Cmd+F (Ctrl+F on Windows and Linux) to find a table or column.
- **Only linked tables** hides the others, and **Keys only** hides the columns
  that are not part of a key.

At the ends of a link, a crow's foot means many rows, a bar means one, and a
circle means that the link can be empty. The diagram is only for viewing: it
does not change your tables, and Rowhound does not save where you moved them.

## Generate data

**File → Generate Data…** adds made-up rows to the tables of a schema, up to
1,000,000 per table. You choose how many each table gets. To fill one table,
right-click it in the sidebar.

Rowhound picks values by each column's type and name, so `email` gets an email
address. It fills linked tables in the right order, keeps keys unique, and
follows enum types and simple checks such as `price > 0` or
`status IN ('new', 'done')`. If the database refuses a row for another rule, or
you stop it, no rows are added. Read-only connections cannot generate data.

## DuckDB

Rowhound does not include DuckDB's library, which is over 60 MB. To open DuckDB
files, install version 2 of it. The `duckdb` command alone is not enough.

- **macOS:** `brew install duckdb`
- **macOS and Linux:** `curl https://install.duckdb.org | DUCKDB_INSTALL=shared bash`
- **Windows (PowerShell):** `$env:DUCKDB_INSTALL="shared"; irm https://install.duckdb.org/install.ps1 | iex`

Then connect again; Rowhound does not need a restart.

## Zova

Rowhound uses Zova 2.0.0-alpha.5, a pre-release whose file format may still
change before 2.0.0, so keep backups. It opens only Zova 2 databases. To open one
made by Zova 1, make a converted copy with Zova 2's
[command-line tool](https://github.com/ata-sesli/zova/releases/tag/v2.0.0-alpha.5),
which leaves the original as it is. Zova 1 cannot open the copy.

```bash
zova migrate old.zova new.zova
```

Zova 2 does not support Intel Macs.

**View → Zova Features** shows what Zova has beyond SQL. To change something
there, the connection must allow changes: edit it and turn off **Open file
read-only**, which is on by default.

- **Store files:** keep objects, vectors or graphs in files of their own. You can
  make a store file, move existing data into one, detach it, and attach it again.
  Zova needs all files of a database to open it, so keep them together.
- **Objects:** preview text, images and other bytes, add a file as an object, and
  save an object to a file.
- **Key-value data:** look through namespaces, find keys by how they start, and
  add, change or delete entries as text or as hexadecimal digits.
- **Vectors:** create collections, add and change vectors, and find the ones
  nearest to numbers that you type or to another vector.
- **Graphs:** draw a graph, follow its edges from node to node, and add, change or
  delete nodes and edges.
- **Change tracking:** have Zova note which rows of a table change, and see and
  acknowledge the changes that each program following the table has not handled.
- **Index builds:** build an index while others keep changing the table, with a
  progress count. You can stop a build, resume it later, or cancel it.
- **Replication:** turn it on or off, create read-only copies of the database
  (standbys), update a copy once or until you stop it, and make a copy an
  ordinary database. Rowhound updates only copies whose files it can reach from
  this computer.
- **Prepared transactions:** save a transaction under an id, and commit or abort
  it later, also from another program.

## Known limitations

- **Logging out of Linux or Windows does not warn about open transactions.**
  Closing the window or quitting asks whether to commit or roll back each one.
  Ending the desktop session there does not, and the database discards the
  uncommitted changes.
- **Cancel does not stop a running SQLite or Zova statement.** The app stops
  waiting for it, but the statement keeps running in the background until it
  finishes, and a write keeps the database file locked until then. PostgreSQL
  statements do stop.
- **SSH tunnels depend on your SSH config.** If the host's entry has
  `LocalForward` lines and one of their ports is taken, the connection fails.
  On macOS, an app opened from the Finder has a short `PATH`, so a
  `ProxyCommand` may need the full path of its program. If Rowhound crashes or
  is force-quit, its `ssh` processes keep running.
- **PgBouncer does not accept read-only mode or a statement timeout.** On a
  read-only connection through PgBouncer you can browse the schema but not run
  statements, and a connection with a statement timeout does not open. For
  transaction pooling, also turn on "Disable prepared statements (PgBouncer)".
- **Completion does not read PostgreSQL's `search_path`.** Names without a
  schema are completed from `public`. It suggests common built-in functions, but
  not the functions defined in your database.
- **Some content cannot be backed up.** A DuckDB table with values that DuckDB
  does not read back from text, such as `VARIANT`, stops the backup with an
  error. Of SQLite's virtual tables, only full-text and R-tree tables keep their
  content. PostgreSQL cannot be backed up through PgBouncer; connect directly.
- **A DuckDB file is open in one program at a time.** While Rowhound can write
  to a file, other programs cannot open it, and the other way round. Two
  Rowhound connections to one file must both be read-only or both not.
- **DuckDB is only tested on macOS with Apple silicon.** Linux and Windows
  should work the same way, but nobody has tried them yet.

## License

[Apache-2.0](LICENSE)
