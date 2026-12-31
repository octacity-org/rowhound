# Installs the latest Rowhound release on Windows for the current user, or updates to it:
#
#   irm https://raw.githubusercontent.com/octacity-org/rowhound/main/scripts/install.ps1 | iex
#
# It puts Rowhound.exe in %LOCALAPPDATA%\Programs\Rowhound and a shortcut in the Start menu.
# install.sh does the same on macOS and Linux.

# In a script block, so that these settings do not stay in the PowerShell window that runs this.
& {
  $ErrorActionPreference = 'Stop'
  # Windows PowerShell 5.1 downloads very slowly while it draws its progress bar.
  $ProgressPreference = 'SilentlyContinue'
  # Older versions of Windows PowerShell do not offer TLS 1.2, which GitHub needs, by themselves.
  [Net.ServicePointManager]::SecurityProtocol =
    [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  if (-not [Environment]::Is64BitOperatingSystem) {
    throw 'Rowhound was not installed: it needs 64-bit Windows.'
  }
  if (Get-Process -Name Rowhound -ErrorAction SilentlyContinue) {
    throw 'Rowhound was not installed: Quit Rowhound first, then run this again.'
  }

  $release = Invoke-RestMethod 'https://api.github.com/repos/octacity-org/rowhound/releases/latest'
  $asset = $release.assets | Where-Object { $_.name -like '*-windows-x64.exe' } | Select-Object -First 1
  if (-not $asset) {
    throw 'Rowhound was not installed: the latest release has no file for Windows.'
  }

  $folder = Join-Path $env:LOCALAPPDATA 'Programs\Rowhound'
  $exe = Join-Path $folder 'Rowhound.exe'
  $download = Join-Path $folder 'Rowhound.exe.download'
  New-Item -ItemType Directory -Force -Path $folder | Out-Null
  try {
    Write-Host "Downloading $($asset.browser_download_url)"
    Invoke-WebRequest -UseBasicParsing -Uri $asset.browser_download_url -OutFile $download
    $digest = 'sha256:' + (Get-FileHash -Algorithm SHA256 -LiteralPath $download).Hash
    # -ne ignores upper and lower case.
    if ($digest -ne $asset.digest) {
      throw "Rowhound was not installed: the download's checksum is not the one GitHub lists."
    }
    # Windows warns about unsigned programs that are marked as downloaded. PowerShell does not
    # mark files; this covers a system that does.
    Unblock-File -LiteralPath $download
    Move-Item -Force -LiteralPath $download -Destination $exe
  } finally {
    Remove-Item -Force -LiteralPath $download -ErrorAction SilentlyContinue
  }

  $menu = Join-Path ([Environment]::GetFolderPath('Programs')) 'Rowhound.lnk'
  $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($menu)
  $shortcut.TargetPath = $exe
  $shortcut.WorkingDirectory = $folder
  $shortcut.Save()
  Write-Host "Installed $exe, and added Rowhound to the Start menu"
}
