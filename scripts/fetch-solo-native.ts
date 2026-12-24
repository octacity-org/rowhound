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

const SOLO_VERSION = "0.6.0"
const RELEASE = `https://github.com/octacity-org/solo/releases/download/v${SOLO_VERSION}`

// SHA-256 digests from the v0.6.0 release assets.
const DIGESTS: Record<string, string> = {
  "solo-native.darwin-arm64.node": "49ed0db2983f0117331d43a2727df3ec3a99c4694bdad40e419fcd7615e74c74",
  "solo-native.darwin-x64.node": "5711702c7e5d38678132658c735391c92b86e2319c179709c1ffc1ccdaab4b64",
  "solo-native.linux-arm64-gnu.node": "97a8e3e505a1bdd157f622eeff959c9fd01929ed40a9dd6241d8120eaeb457e4",
  "solo-native.linux-x64-gnu.node": "49d6602eb80a2fdfdec930718033c78b399298c2bd1685cb5e2cc95f86d6acc1",
  "solo-native.win32-arm64-msvc.node": "19656df3a9981b5c3a52b645a1b4254e558c35990f41c1b520e7fdb8382daa29",
  "solo-native.win32-x64-msvc.node": "e4e63f20cd3c171dfde67f83dd4653b0c095fff8017d309d81ce0753fa1dcaab",
  "solo-native-automation.darwin-arm64.node": "e34c226e3bc73f5fb5d327fd53a9418ab41122226e1a2b1b1aa49323054341c0",
  "solo-native-automation.darwin-x64.node": "97c7438cfdc1eaed622e149836772f7fdded39eca715f364115fcfacf8640be4",
  "solo-native-automation.linux-arm64-gnu.node": "93bbdb2558979fd6fd3e80d873d21b46fe21b708da66a12d79a773f602dea671",
  "solo-native-automation.linux-x64-gnu.node": "497e12174e867e26eaba830fb8934e1a03c9627594227c300058d8124ce487f2",
  "solo-native-automation.win32-arm64-msvc.node": "b59e0c546c8da80db15569027d7dbc9f31c93df3cbafa13b261883d3a2b017ba",
  "solo-native-automation.win32-x64-msvc.node": "c21b932b8026ee9b14c1bffd7dfa03913a814836c054ba59b651b5792b0bf736",
  "solo-context-menu.darwin-arm64": "d2ba3b33fa7e17697797a3fb39222159e9bc5c6a57c672b1fbabae8e58683f69",
  "solo-context-menu.darwin-x64": "d10554fd39a79eda605d96d56ad7124282e7e2cfd2a4030a5b28586eae2321fe",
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
