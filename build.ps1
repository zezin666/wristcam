$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
if (!(Test-Path src/client-id.js)) {
  $id = [guid]::NewGuid().ToString('N').Substring(0,12)
  Set-Content src/client-id.js "export const clientId = '$id'" -Encoding ascii
}
gx.cmd build -d oppo-rtos-watch
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$source = '.glyphix-work/dist/oppo-rtos-watch/dev.wristcam.remote'
New-Item -ItemType Directory -Force dist | Out-Null
Copy-Item "$source/bundle.pkg" dist/wristcam.pkg
Compress-Archive -Path "$source/bundle.pkg","$source/manifest.json","$source/icon.png" -DestinationPath dist/wristcam.zip -Force
Move-Item dist/wristcam.zip dist/wristcam.rpk -Force
Get-ChildItem dist
