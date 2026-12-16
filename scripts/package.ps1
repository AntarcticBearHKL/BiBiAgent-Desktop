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
  # window, so stage its small bundle (html + ai/api chunks + fonts) next to
  # the engine runtime where the player resolves resources/runtime/ai/ai.html.
  $aiRuntime = Join-Path $runtime 'ai'
  if (Test-Path $aiRuntime) { Remove-Item $aiRuntime -Recurse -Force }
  New-Item -ItemType Directory -Force (Join-Path $aiRuntime 'assets') | Out-Null
  Copy-Item (Join-Path $root 'dist\ai.html') (Join-Path $aiRuntime 'ai.html') -Force
  Get-ChildItem (Join-Path $root 'dist\assets') -File |
    Where-Object { $_.Name -like 'ai-*' -or $_.Name -like 'api-*' } |
    ForEach-Object { Copy-Item $_.FullName (Join-Path $aiRuntime 'assets') -Force }
  Copy-Item (Join-Path $root 'dist\fonts') (Join-Path $aiRuntime 'fonts') -Recurse -Force
  npx electron-builder --win --x64
  if ($LASTEXITCODE -ne 0) { throw 'electron-builder failed' }
} finally {
  Pop-Location
}
Write-Output "installer -> $(Join-Path $root 'release')"
