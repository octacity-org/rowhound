// Puts this platform's Solo native addon from the Solo GitHub release beside
// the @solo/native loader in node_modules, as Solo's README describes under
// "Using a release instead of a checkout". `bun install` runs it after every
// install, because a reinstall replaces node_modules/@solo/native.
//
//   bun scripts/fetch-solo-native.ts           automation addon (development, tests)
//   bun scripts/fetch-solo-native.ts --lean    lean addon (release packaging)

import { createHash } from "node:crypto"
import { existsSync, readFileSync, writeFileSync, chmodSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"

const SOLO_VERSION = "0.9.0"
const RELEASE = `https://github.com/octacity-org/solo/releases/download/v${SOLO_VERSION}`

// SHA-256 digests from the v0.9.0 release assets.
const DIGESTS: Record<string, string> = {
  "solo-native.darwin-arm64.node": "fe0f7f43b92fad1e5761948f8c52be61df5f880392f2bae18bf4c583e4428363",
  "solo-native.darwin-x64.node": "e73983851436f63dba0ba74027a0178890ab7137d38bcbefcf23ea7f16afe5a8",
  "solo-native.linux-arm64-gnu.node": "89a88f3cbb26788f9ad809d87c976665919007d5e73d99d30c889a4dca30edd5",
  "solo-native.linux-x64-gnu.node": "be06a9eca749c1e9a561ff6bad1207f72bbae59e323fbc4cf08969d86b02d026",
  "solo-native.win32-arm64-msvc.node": "026aa8b91c6f69da7119f3742eddca333f0c1bb07f397a6880c92bf468a26438",
  "solo-native.win32-x64-msvc.node": "ee031f2c085d9ba04e6b1f8af0f25aac06ae53c857f0552b9b5673edb72bb0d1",
  "solo-native-automation.darwin-arm64.node": "97635c6d80ce4563ef2532a643f870390fb47fc454389dc2c01ff418dd071b21",
  "solo-native-automation.darwin-x64.node": "2fd5991d784015fc88103d12fb34216a6b1b07d518856e9c325174d1a980dc63",
  "solo-native-automation.linux-arm64-gnu.node": "9a6af5c0f0abe86431fdc8dca5e4dd37318a3d2f7fe43b97f9bba3cb52627f6d",
  "solo-native-automation.linux-x64-gnu.node": "59d191a4d0e1f5fe96b0ccea1a8165d18244b8469a3223a2cc3269871a5057ca",
  "solo-native-automation.win32-arm64-msvc.node": "594a9d2dae949becdced42601d7812956b7a3f7f752c99b188bf499f7e663999",
  "solo-native-automation.win32-x64-msvc.node": "c568dbb5efeb3f0743401d42eb225558ff133b33b21439d5dd34b2093cf52edc",
  "solo-context-menu.darwin-arm64": "707cef8f321ccebd7a8e838ec7cdf400ab70c096e9955569632eb1c2884770c9",
  "solo-context-menu.darwin-x64": "8c160b23d2ad25e94e8b23e7cc327735608af9e648ff5a319b34fc5c93c5bead",
}

// Node's platform and arch, as named in the release assets.
const TARGETS: Record<string, string> = {
  "darwin-arm64": "darwin-arm64",
  "darwin-x64": "darwin-x64",
  "linux-arm64": "linux-arm64-gnu",
  "linux-x64": "linux-x64-gnu",
  "win32-arm64": "win32-arm64-msvc",
  "win32-x64": "win32-x64-msvc",
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

async function fetchAsset(asset: string, dest: string) {
  const digest = DIGESTS[asset]
  if (existsSync(dest) && sha256(readFileSync(dest)) === digest) {
    console.log(`${dest} is up to date`)
    return
  }
  console.log(`Downloading ${asset} from Solo v${SOLO_VERSION}...`)
  const response = await fetch(`${RELEASE}/${asset}`)
  if (!response.ok) throw new Error(`${asset}: HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  const actual = sha256(bytes)
  if (actual !== digest) throw new Error(`${asset}: SHA-256 ${actual}, expected ${digest}`)
  writeFileSync(dest, bytes)
}

const target = TARGETS[`${process.platform}-${process.arch}`]
if (!target) throw new Error(`Solo has no native addon for ${process.platform}-${process.arch}`)

// Find the loader the same way @solo/solid's Vite plugin does: through
// @solo/solid's own dependency on @solo/native.
const appRequire = createRequire(join(import.meta.dir, "../packages/app/package.json"))
const soloSolid = dirname(dirname(appRequire.resolve("@solo/solid")))
const nativeDir = dirname(createRequire(join(soloSolid, "package.json")).resolve("@solo/native/package.json"))

const flavour = process.argv.includes("--lean") ? "solo-native" : "solo-native-automation"
await fetchAsset(`${flavour}.${target}.node`, join(nativeDir, `solo-native.${target}.node`))

if (process.platform === "darwin") {
  const helper = `solo-context-menu.${target}`
  const dest = join(nativeDir, helper)
  await fetchAsset(helper, dest)
  chmodSync(dest, 0o755)
}
