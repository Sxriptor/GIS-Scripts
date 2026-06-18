param(
  [string]$HarDir = "C:\Users\coler\Desktop\Backup\development\watrways\scripts\route-hars",
  [int]$PollSeconds = 300
)

$ErrorActionPreference = "Stop"

$TileScrDir = "C:\Users\coler\Desktop\Backup\development\watrways\scripts\TileScr"

Set-Location $TileScrDir

if (!(Test-Path $HarDir)) {
  throw "Missing HAR directory: $HarDir"
}

$HarFiles = Get-ChildItem -Path $HarDir -Filter "*.har" -File | Sort-Object Name

Write-Host "Watching for completed route HAR files in $HarDir"
Write-Host "Polling every $PollSeconds seconds. Stop with Ctrl+C or close this terminal."

while ($true) {
  $HarFiles = Get-ChildItem -Path $HarDir -Filter "*.har" -File | Sort-Object Name

  if ($HarFiles.Count -eq 0) {
    Write-Host "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') - No completed route .har files found."
  }

  $CompletedStates = @("PA","WA","VA","WV","MT","MI")

  foreach ($HarFile in $HarFiles) {
    $Name = [System.IO.Path]::GetFileNameWithoutExtension($HarFile.Name).ToUpperInvariant()

    # Parse STATE_ROUTE from filename
    if ($Name -match '^([A-Z]+)_(\d+)$') {
      $State = $Matches[1]
      $Route = [int]$Matches[2]
    } else {
      $State = $null
      $Route = $null
    }

    # Skip completed states
    if ($State -and $CompletedStates -contains $State) {
      Write-Host "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') - Skipping $($HarFile.Name): state $State already completed"
      continue
    }

    # Only process routes 7-14
    if ($Route -ne $null -and ($Route -lt 7 -or $Route -gt 14)) {
      Write-Host "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') - Skipping $($HarFile.Name): route $Route outside range 7-14"
      continue
    }

    $OutputPmtiles = Join-Path $TileScrDir "$Name.pmtiles"

    if (Test-Path $OutputPmtiles) {
      Write-Host "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') - Skipping $($HarFile.Name): $Name.pmtiles already exists"
      continue
    }

    Write-Host "`n$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') - Processing $($HarFile.Name) -> $Name"
    Copy-Item -LiteralPath $HarFile.FullName -Destination (Join-Path $TileScrDir "input.har") -Force

    .\scrap.ps1 -Name $Name
  }

  Start-Sleep -Seconds $PollSeconds
}
