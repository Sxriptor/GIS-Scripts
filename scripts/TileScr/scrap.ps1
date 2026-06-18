param(
  [string]$Name
)

$ErrorActionPreference = "Stop"

Set-Location "C:\Users\coler\Desktop\Backup\development\watrways\scripts\TileScr"

if ([string]::IsNullOrWhiteSpace($Name)) {
  $Name = Read-Host "Enter output name, example bluemarshPA"
}

$PmtilesExe = "C:\Users\coler\Downloads\go-pmtiles_1.30.3_Windows_x86_64\pmtiles.exe"

if (!(Test-Path ".\input.har")) {
  throw "Missing input.har in TileScr folder"
}

if (!(Test-Path $PmtilesExe)) {
  throw "Missing pmtiles.exe at $PmtilesExe"
}

Write-Host "`n[1/5] Extracting tile URLs..."
python .\extract-har.py

Write-Host "`n[2/5] Downloading encrypted PBF tiles..."
.\download_tiles.ps1

Write-Host "`n[3/5] Decoding tiles..."
node .\batch_decode_tiles.js

Write-Host "`n[4/5] Creating MBTiles..."
node .\folder_to_mbtiles.js decoded_tiles "$Name.mbtiles"

Write-Host "`n[5/5] Converting MBTiles to PMTiles..."
& $PmtilesExe convert "$Name.mbtiles" "$Name.pmtiles"

Write-Host "`nDone!"
Write-Host "Created: $Name.pmtiles"
