#!/bin/bash
# Installs the latest Rowhound release on macOS or Linux, or updates to it:
#
#   curl -fsSL https://raw.githubusercontent.com/octacity-org/rowhound/main/scripts/install.sh | bash
#
#   macOS   Rowhound.app in /Applications, or in ~/Applications if you may not write there
#   Linux   ~/.local/bin/rowhound, with a menu entry and an icon in ~/.local/share
#
# install.ps1 does the same on Windows.

set -euo pipefail

API=https://api.github.com/repos/octacity-org/rowhound/releases/latest
APP_ID=org.octacity.rowhound

fail() {
  echo "Rowhound was not installed: $1" >&2
  exit 1
}

cleanup() {
  if [ -d "$work/volume/Rowhound.app" ]; then hdiutil detach -quiet "$work/volume" || true; fi
  rm -rf "$work"
}

# Downloads the release's file whose name ends in $1 to $2, and checks its SHA-256.
download() {
  local release asset url digest actual
  release=$(curl -fsSL "$API") || fail "could not read the latest release from GitHub."
  # Each file's name comes before its digest and its address.
  asset=$(
    grep -oE '"(name|digest|browser_download_url)": *"[^"]*"' <<<"$release" |
      awk -F'"' -v suffix="$1" '
        $2 == "name" { found = substr($4, length($4) - length(suffix) + 1) == suffix }
        found && $2 == "digest" { digest = $4 }
        found && $2 == "browser_download_url" { print $4, digest; exit }
      '
  ) || true
  [ -n "$asset" ] || fail "the latest release has no file for this system (*$1)."
  read -r url digest <<<"$asset"

  echo "Downloading $url"
  curl -fL --progress-bar -o "$2" "$url" || fail "the download failed."
  if command -v sha256sum >/dev/null; then
    actual=$(sha256sum "$2")
  else
    actual=$(shasum -a 256 "$2")
  fi
  [ "sha256:${actual%% *}" = "$digest" ] || fail "the download's checksum is not the one GitHub lists."
}

install_macos() {
  # `uname -m` says x86_64 in a terminal that runs under Rosetta.
  [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ] || fail "it needs a Mac with Apple silicon."
  if pgrep -x Rowhound >/dev/null; then fail "Quit Rowhound first, then run this again."; fi

  local apps=/Applications
  if [ ! -w "$apps" ]; then
    apps=$HOME/Applications
    mkdir -p "$apps"
  fi
  download "-macos-arm64.dmg" "$work/rowhound.dmg"
  mkdir "$work/volume"
  hdiutil attach -quiet -nobrowse -readonly -mountpoint "$work/volume" "$work/rowhound.dmg" ||
    fail "could not open the disk image."

  # Copy first, so that a failed copy leaves the installed version alone.
  local new="$apps/.Rowhound.app.new"
  rm -rf "$new"
  ditto "$work/volume/Rowhound.app" "$new" || fail "could not copy it to $apps."
  # Rowhound has no Apple certificate, so macOS blocks it while it is marked as downloaded.
  # curl does not mark files; this covers a system that does.
  xattr -dr com.apple.quarantine "$new"
  rm -rf "$apps/Rowhound.app"
  mv "$new" "$apps/Rowhound.app"
  echo "Installed $apps/Rowhound.app"
}

install_linux() {
  local arch glibc
  arch=$(uname -m)
  [ "$arch" = x86_64 ] || fail "there is no Linux package for $arch, only for x86_64."
  glibc=$(getconf GNU_LIBC_VERSION 2>/dev/null) || glibc="glibc 0"
  [ "$(printf '%s\n' 2.35 "${glibc#glibc }" | sort -V | head -n 1)" = 2.35 ] ||
    fail "it needs glibc 2.35 or newer; \`ldd --version\` shows yours."
  if pgrep -x rowhound >/dev/null; then fail "Quit Rowhound first, then run this again."; fi

  download "-linux-x64.tar.gz" "$work/rowhound.tar.gz"
  mkdir "$work/files"
  tar -xzf "$work/rowhound.tar.gz" -C "$work/files" --strip-components 1

  local bin=$HOME/.local/bin share=$HOME/.local/share
  local menu=$share/applications icons=$share/icons/hicolor/512x512/apps
  mkdir -p "$bin" "$menu" "$icons"
  install -m 755 "$work/files/rowhound" "$bin/rowhound"
  install -m 644 "$work/files/$APP_ID.png" "$icons/$APP_ID.png"
  # With the full path, the menu entry works also when ~/.local/bin is not on the PATH.
  sed "s|^Exec=.*|Exec=\"$bin/rowhound\"|" "$work/files/$APP_ID.desktop" >"$menu/$APP_ID.desktop"
  echo "Installed $bin/rowhound, and added Rowhound to the app menu"
}

# Called on the last line, so that a download of this script that breaks off runs nothing.
main() {
  work=$(mktemp -d)
  trap cleanup EXIT
  case "$(uname -s)" in
    Darwin) install_macos ;;
    Linux) install_linux ;;
    *) fail "this script is for macOS and Linux. On Windows, use install.ps1." ;;
  esac
}

main
