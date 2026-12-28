$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$buildDir = Join-Path $scriptDir "build"
$binDir = Join-Path $scriptDir "bin"

$cmakeCmd = Get-Command cmake -ErrorAction SilentlyContinue
if ($cmakeCmd) {
    $cmake = $cmakeCmd.Source
} elseif (Test-Path "D:\Program Files\CMake\bin\cmake.exe") {
    $cmake = "D:\Program Files\CMake\bin\cmake.exe"
} else {
    throw "CMake executable not found. Please install CMake or add it to PATH."
}

Write-Host "[native-player] Using CMake: $cmake"
Write-Host "[native-player] Configuring in $buildDir ..."

& $cmake -S $scriptDir -B $buildDir -G "Visual Studio 17 2022" -A x64
if ($LASTEXITCODE -ne 0) {
    throw "CMake configure failed with exit code $LASTEXITCODE"
}

Write-Host "[native-player] Building Release ..."
& $cmake --build $buildDir --config Release --parallel
if ($LASTEXITCODE -ne 0) {
    throw "CMake build failed with exit code $LASTEXITCODE"
}

New-Item -ItemType Directory -Force -Path $binDir | Out-Null

$addonSrc = Join-Path $buildDir "Release\peasyo-native-player.win32-x64-msvc.node"
$smokeSrc = Join-Path $buildDir "Release\native_player_smoke_test.exe"

if (-not (Test-Path $addonSrc)) {
    throw "Expected addon output not found: $addonSrc"
}
if (-not (Test-Path $smokeSrc)) {
    throw "Expected smoke test output not found: $smokeSrc"
}

Copy-Item -Force $addonSrc (Join-Path $binDir "peasyo-native-player.win32-x64-msvc.node")
Copy-Item -Force $smokeSrc (Join-Path $binDir "native_player_smoke_test.exe")

Write-Host "[native-player] Built successfully:"
Get-Item (Join-Path $binDir "peasyo-native-player.win32-x64-msvc.node"), (Join-Path $binDir "native_player_smoke_test.exe") | Select-Object Name, Length, LastWriteTime
