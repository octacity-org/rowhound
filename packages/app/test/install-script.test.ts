import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const script = join(import.meta.dir, "../../../scripts/install.sh")
const packageName = "Rowhound-0.1.0-linux-x64"

let dir: string
let home: string

/** Puts a command in front of the system's own on the script's PATH. */
function stub(name: string, body: string) {
  const file = join(dir, "bin", name)
  writeFileSync(file, `#!/bin/bash\n${body}\n`)
  chmodSync(file, 0o755)
}

/** What GitHub answers for the latest release, with the fields in its order. */
function release(digest: string) {
  const asset = (name: string, sha256: string) => ({
    name,
    uploader: { login: "github-actions[bot]" },
    digest: `sha256:${sha256}`,
    browser_download_url: `https://example.test/${name}`,
  })
  return {
    tag_name: "v0.1.0",
    name: "v0.1.0",
    assets: [
      asset("Rowhound-0.1.0-macos-arm64.dmg", "0".repeat(64)),
      asset(`${packageName}.tar.gz`, digest),
      asset("Rowhound-0.1.0-windows-x64.exe", "1".repeat(64)),
    ],
    body: 'Adds "name": "x-linux-x64.tar.gz", and more',
  }
}

function publish(json: string) {
  writeFileSync(join(dir, "release.json"), json)
}

function install() {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["bash"], {
    // As `curl ... | bash` runs it.
    stdin: readFileSync(script),
    env: { HOME: home, TMPDIR: dir, PATH: `${join(dir, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin` },
  })
  return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() }
}

const installed = () => join(home, ".local/bin/rowhound")

describe.skipIf(process.platform === "win32")("install.sh on Linux", () => {
  let digest: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rowhound-install-"))
    home = join(dir, "home")
    mkdirSync(home)
    mkdirSync(join(dir, "bin"))

    const files = join(dir, packageName)
    mkdirSync(files)
    writeFileSync(join(files, "rowhound"), "new program")
    writeFileSync(join(files, "org.octacity.rowhound.png"), "icon")
    writeFileSync(
      join(files, "org.octacity.rowhound.desktop"),
      "[Desktop Entry]\nName=Rowhound\nExec=rowhound\nTerminal=false\n",
    )
    const archive = join(dir, "package.tar.gz")
    expect(Bun.spawnSync(["tar", "-czf", archive, "-C", dir, packageName]).exitCode).toBe(0)
    digest = createHash("sha256").update(readFileSync(archive)).digest("hex")
    publish(JSON.stringify(release(digest), null, 2))

    stub("uname", 'case "$1" in -m) echo x86_64 ;; *) echo Linux ;; esac')
    stub("getconf", "echo glibc 2.35")
    stub("pgrep", "exit 1")
    stub(
      "curl",
      `while [ $# -gt 0 ]; do
  case "$1" in -o) out=$2; shift ;; https://*) url=$1 ;; esac
  shift
done
case "$url" in
  https://api.github.com/repos/octacity-org/rowhound/releases/latest) cat "${dir}/release.json" ;;
  https://example.test/${packageName}.tar.gz) cp "${archive}" "$out" ;;
  *) echo "unexpected $url" >&2; exit 22 ;;
esac`,
    )
  })

  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  test("installs the program, its menu entry and its icon", () => {
    const result = install()
    expect(result.stderr).toBe("")
    expect(result.exitCode).toBe(0)
    expect(readFileSync(installed(), "utf8")).toBe("new program")
    expect(statSync(installed()).mode & 0o777).toBe(0o755)
    const share = join(home, ".local/share")
    // The menu entry works also when ~/.local/bin is not on the desktop session's PATH.
    expect(
      readFileSync(join(share, "applications/org.octacity.rowhound.desktop"), "utf8"),
    ).toContain(`\nExec="${installed()}"\n`)
    expect(
      readFileSync(join(share, "icons/hicolor/512x512/apps/org.octacity.rowhound.png"), "utf8"),
    ).toBe("icon")
  })

  test("replaces an earlier version, and reads release data on one line", () => {
    mkdirSync(join(home, ".local/bin"), { recursive: true })
    writeFileSync(installed(), "old program")
    publish(JSON.stringify(release(digest)))
    expect(install().exitCode).toBe(0)
    expect(readFileSync(installed(), "utf8")).toBe("new program")
  })

  test("installs nothing when the checksum differs", () => {
    publish(JSON.stringify(release("a".repeat(64)), null, 2))
    const result = install()
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("checksum")
    expect(existsSync(installed())).toBe(false)
  })

  test.each([
    ["an old glibc", "getconf", "echo glibc 2.31", "glibc 2.35"],
    ["no glibc", "getconf", "exit 1", "glibc 2.35"],
    ["another processor", "uname", '[ "$1" = -m ] && echo aarch64 || echo Linux', "aarch64"],
    ["a running Rowhound", "pgrep", "exit 0", "Quit Rowhound"],
    ["no release", "curl", "exit 22", "latest release"],
  ])("stops with a message for %s", (_case, command, body, message) => {
    stub(command, body)
    const result = install()
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(message)
    expect(existsSync(installed())).toBe(false)
  })
})
