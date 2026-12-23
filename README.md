# Rowhound

A native desktop database client for PostgreSQL, SQLite and Zova, built on
[Solo](https://github.com/octacity-org/solo) (TypeScript and Solid over GPUI).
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
[GitHub Releases](https://github.com/octacity-org/rowhound/releases). There is
no release yet; until the first one, build from source.

The packages are not signed by a registered developer, so macOS and Windows
warn the first time you open the app.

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

`~/.local/bin` must be on your desktop session's `PATH`. Rowhound needs glibc
2.43 or newer; `ldd --version` shows yours.

**Windows.** Run the `.exe`; there is no installer. If Windows shows "Windows
protected your PC", choose **More info**, then **Run anyway**. Windows 11 with
Smart App Control turned on can block an unsigned app without that choice.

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
[`v0.5.0` release](https://github.com/octacity-org/solo/releases/tag/v0.5.0):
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

## Known limitations

- **Quitting does not warn about open transactions.** Closing the window asks
  whether to commit or roll back each open transaction. Quitting with Cmd+Q
  (Ctrl+Q on Linux and Windows) or the Quit menu item does not ask, and the
  database discards the uncommitted changes. Commit before you quit. Solo
  cannot ask an app before it quits yet; see
  [octacity-org/solo#219](https://github.com/octacity-org/solo/issues/219).

- **Cancel does not stop a running SQLite or Zova statement.** The app stops
  waiting for it, but the statement keeps running in the background until it
  finishes, and a write keeps the database file locked until then. PostgreSQL
  statements do stop.
- **Completion does not read PostgreSQL's `search_path`.** Names without a
  schema are completed from `public`. It suggests common built-in functions, but
  not the functions defined in your database.

## License

[Apache-2.0](LICENSE)
