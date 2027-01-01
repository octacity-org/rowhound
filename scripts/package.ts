// Builds the package that Rowhound releases for the platform this runs on.
//
//   bun scripts/package.ts [output folder]     (default: dist)
//
//   macOS     Rowhound-<version>-macos-<arch>.dmg       Rowhound.app, signed ad hoc only
//   Linux     Rowhound-<version>-linux-<arch>.tar.gz    the executable, its .desktop file and icon
//   Windows   Rowhound-<version>-windows-x64.exe        one unsigned executable
//
// Each package holds Bun, the app and the native addons in one executable, following Solo's
// examples/tasks/package.mts, examples/compile-chat.ts and docs/linux-packaging.md.

import { chmodSync, copyFileSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"

const NAME = "Rowhound"
const DESCRIPTION = "Desktop database client"
const root = resolve(import.meta.dir, "..")
const app = join(root, "packages/app")
const icons = join(root, "assets/icons")
const { version, solo } = await Bun.file(join(app, "package.json")).json()
const appId: string = solo.identifier

const out = resolve(process.argv[2] ?? join(root, "dist"))
const work = join(out, "work")
const platform = { darwin: "macos", linux: "linux", win32: "windows" }[process.platform as string]
if (!platform) throw new Error(`Rowhound has no package for ${process.platform}`)
const packageName = `${NAME}-${version}-${platform}-${process.arch}`

async function run(command: string[], env: Record<string, string> = {}) {
  console.log(`[package] ${command.join(" ")}`)
  const child = Bun.spawn(command, {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ["ignore", "inherit", "inherit"],
  })
  if ((await child.exited) !== 0) throw new Error(`${command[0]} failed`)
}

/** Compiles the app into one executable. */
async function compile(outfile: string) {
  // Keep the temporary Vite bundle inside packages/app so `bun build` resolves
  // `@solo/solid/_native` through packages/app/node_modules under isolated installs.
  const bundle = join(app, ".package-bundle")
  await run(["bun", "run", "--cwd", "packages/sql-syntax", "build"])
  // The lean addon has no automation server. Development and the tests need the other one back.
  await run(["bun", "scripts/fetch-solo-native.ts", "--lean"])
  try {
    await run(
      ["bun", "run", "--cwd", "packages/app", "vite", "build", "--outDir", bundle, "--emptyOutDir"],
      { ROWHOUND_PACKAGE: "1", SOLO_AUTOMATION: "" },
    )
    // `ssh` starts the executable again to ask for a password; see driver-api/src/askpass.ts.
    const askpass = join(root, "packages/driver-api/src/askpass.ts")
    writeFileSync(
      join(bundle, "launcher.js"),
      `if (process.env.ROWHOUND_ASKPASS) await import(${JSON.stringify(askpass)})
else await import("./index.js")
`,
    )
    // On macOS the app itself runs in a Worker, which Bun embeds only as an entry of its own.
    const entries = ["launcher.js", ...(process.platform === "darwin" ? ["index.app.js"] : [])]
    const windows = [
      "--windows-hide-console",
      `--windows-icon=${join(icons, "rowhound.ico")}`,
      `--windows-title=${NAME}`,
      "--windows-publisher=Octacity",
      `--windows-version=${version}.0`,
      `--windows-description=${DESCRIPTION}`,
    ]
    await run([
      "bun",
      "build",
      ...entries.map((entry) => join(bundle, entry)),
      "--compile",
      "--trim",
      "--minify",
      ...(process.platform === "win32" ? windows : []),
      "--outfile",
      outfile,
    ])
  } finally {
    try {
      await run(["bun", "scripts/fetch-solo-native.ts"])
    } finally {
      rmSync(bundle, { recursive: true, force: true })
    }
  }
}

async function packageMacos(): Promise<string> {
  const volume = join(work, "volume")
  const contents = join(volume, `${NAME}.app/Contents`)
  mkdirSync(join(contents, "MacOS"), { recursive: true })
  mkdirSync(join(contents, "Resources"))
  await compile(join(contents, "MacOS", NAME))

  const iconset = join(work, "AppIcon.iconset")
  mkdirSync(iconset)
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const pixels = String(size * scale)
      const file = join(iconset, `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`)
      await run(["sips", "-z", pixels, pixels, join(icons, "rowhound-macos.png"), "--out", file])
    }
  }
  await run(["iconutil", "-c", "icns", iconset, "-o", join(contents, "Resources/AppIcon.icns")])

  const info = {
    CFBundleDisplayName: NAME,
    CFBundleExecutable: NAME,
    CFBundleIconFile: "AppIcon",
    CFBundleIdentifier: appId,
    CFBundleInfoDictionaryVersion: "6.0",
    CFBundleName: NAME,
    CFBundlePackageType: "APPL",
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
  }
  const entries = Object.entries(info).map(([key, value]) => `<key>${key}</key><string>${value}</string>`)
  writeFileSync(
    join(contents, "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
${entries.join("\n")}
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
`,
  )
  // Solo opens menus through this helper, and looks for it only here in a packaged app.
  // `codesign --deep` does not sign programs in Resources, so it gets a signature of its own.
  const soloSolid = createRequire(join(app, "package.json")).resolve("@solo/solid")
  const soloNative = dirname(createRequire(soloSolid).resolve("@solo/native/package.json"))
  const helperName = `solo-context-menu.darwin-${process.arch}`
  const helper = join(contents, "Resources", helperName)
  copyFileSync(join(soloNative, helperName), helper)
  chmodSync(helper, 0o755)
  await run(["codesign", "--force", "--sign", "-", helper])

  // There is no Apple certificate. Apple silicon runs no code without at least this signature.
  await run(["codesign", "--force", "--deep", "--sign", "-", join(volume, `${NAME}.app`)])

  symlinkSync("/Applications", join(volume, "Applications"))
  const dmg = join(out, `${packageName}.dmg`)
  // hdiutil makes its default APFS image too small for an executable of this size.
  await run([
    ...["hdiutil", "create", "-volname", NAME, "-srcfolder", volume],
    ...["-fs", "HFS+", "-format", "ULMO", "-ov", dmg],
  ])
  return dmg
}

async function packageLinux(): Promise<string> {
  const folder = join(work, packageName)
  mkdirSync(folder)
  await compile(join(folder, "rowhound"))
  chmodSync(join(folder, "rowhound"), 0o755)
  copyFileSync(join(icons, "rowhound.png"), join(folder, `${appId}.png`))
  // StartupWMClass is the window's app ID, which Solo takes from the app's identifier.
  writeFileSync(
    join(folder, `${appId}.desktop`),
    `[Desktop Entry]
Type=Application
Name=${NAME}
Comment=${DESCRIPTION}
Exec=rowhound
Icon=${appId}
Terminal=false
Categories=Development;Database;
StartupWMClass=${appId}
`,
  )
  const archive = join(out, `${packageName}.tar.gz`)
  await run(["tar", "-czf", archive, "-C", work, packageName])
  return archive
}

async function packageWindows(): Promise<string> {
  const exe = join(out, `${packageName}.exe`)
  await compile(exe)
  return exe
}

rmSync(work, { recursive: true, force: true })
mkdirSync(work, { recursive: true })
const packagers = { macos: packageMacos, linux: packageLinux, windows: packageWindows }
const file = await packagers[platform as keyof typeof packagers]()
rmSync(work, { recursive: true, force: true })
console.log(`[package] ${file} (${(statSync(file).size / 1024 / 1024).toFixed(1)} MB)`)
