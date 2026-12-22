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
the automation server, which development and tests use; release builds run
`bun scripts/fetch-solo-native.ts --lean` for the addon without it.

## Known limitations

- **Quitting does not warn about open transactions.** Closing the window asks
  whether to commit or roll back each open transaction. Quitting with Cmd+Q
  (Ctrl+Q on Linux and Windows) or the Quit menu item does not ask, and the
  database discards the uncommitted changes. Commit before you quit. Solo
  cannot ask an app before it quits yet; see
  [octacity-org/solo#219](https://github.com/octacity-org/solo/issues/219).

## License

[Apache-2.0](LICENSE)
