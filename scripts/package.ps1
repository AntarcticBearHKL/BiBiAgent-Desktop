$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
& (Join-Path $PSScriptRoot 'build-engine.ps1')
if ($LASTEXITCODE -ne 0) { throw 'engine build failed' }

$runtime = Join-Path $root 'runtime'
$ffmpegSource = $env:BILI_FFMPEG_DIR
if (-not $ffmpegSource) {
  # Prefer the shared SDK the engine is linked against: its small ffmpeg.exe /
  # ffprobe.exe use the same DLL set already copied beside them. A static
  # build from PATH would add ~170 MB of duplicate binaries to the installer.
  $sdk = Get-ChildItem (Join-Path $root 'native\ffmpeg81') -Directory -Filter 'ffmpeg-n8.1-*' -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if ($sdk -and (Test-Path (Join-Path $sdk.FullName 'bin\ffmpeg.exe'))) {
    $ffmpegSource = Join-Path $sdk.FullName 'bin'
  }
}
if (-not $ffmpegSource) {
  $command = Get-Command ffmpeg.exe -ErrorAction SilentlyContinue
  if ($command) { $ffmpegSource = Split-Path $command.Source }
}
if (-not $ffmpegSource) { $ffmpegSource = 'C:\Programs\ffmpeg-unpack\bin' }
$ffmpegTarget = Join-Path $runtime 'ffmpeg\bin'
New-Item -ItemType Directory -Force $ffmpegTarget | Out-Null
foreach ($exe in @('ffmpeg.exe', 'ffprobe.exe')) {
  $source = Join-Path $ffmpegSource $exe
  if (Test-Path $source) {
    Copy-Item $source (Join-Path $ffmpegTarget $exe) -Force
  } else {
    Write-Warning "missing $source (the app will use BILI_FFMPEG_DIR or the system fallback)"
  }
}

Push-Location $root
try {
  npm run build:renderer
  if ($LASTEXITCODE -ne 0) { throw 'renderer build failed' }
  # The AI sidebar is rendered by WebView2 inside the native owned sidebar
  # window, so stage its bundle next to the engine runtime where the player
  # resolves resources/runtime/ai/ai.html. Copy the whole Vite asset folder:
  # Rollup emits shared chunks under feature names (for example RichText-*.js)
  # that ai.html imports, and missing one leaves the sidebar completely blank.
  $aiRuntime = Join-Path $runtime 'ai'
  if (Test-Path $aiRuntime) { Remove-Item $aiRuntime -Recurse -Force }
  New-Item -ItemType Directory -Force $aiRuntime | Out-Null
  Copy-Item (Join-Path $root 'dist\ai.html') (Join-Path $aiRuntime 'ai.html') -Force
  Copy-Item (Join-Path $root 'dist\assets') (Join-Path $aiRuntime 'assets') -Recurse -Force
  Copy-Item (Join-Path $root 'dist\fonts') (Join-Path $aiRuntime 'fonts') -Recurse -Force
  npx electron-builder --win --x64
  if ($LASTEXITCODE -ne 0) { throw 'electron-builder failed' }
} finally {
  Pop-Location
}
Write-Output "installer -> $(Join-Path $root 'release')"
