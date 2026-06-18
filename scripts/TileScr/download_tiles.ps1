# Bathymetry tile downloader
# Downloads PBF tiles and organizes them by z/x/y structure

param(
    [string]$UrlFile = "C:\Users\coler\Desktop\Backup\development\watrways\scripts\TileScr\matched_tile_urls.txt",
    [string]$OutputDir = "C:\Users\coler\Desktop\Backup\development\watrways\scripts\TileScr\tiles"
)

# Create output directory if it doesn't exist
if (-not (Test-Path $OutputDir)) {
    New-Item -ItemType Directory -Path $OutputDir | Out-Null
    Write-Host "Created output directory: $OutputDir"
}

# Read URLs from file
$urls = @(Get-Content $UrlFile | Where-Object { $_.Trim() -ne "" })
Write-Host "Found $($urls.Count) tiles to download"

$downloaded = 0
$failed = 0

foreach ($url in $urls) {
    # Extract z/x/y from URL
    # URL pattern: .../tiles_webclient/Z/X/Y.pbf?...
    if ($url -match '/tiles_webclient/(\d+)/(\d+)/(\d+)\.pbf') {
        $z = $matches[1]
        $x = $matches[2]
        $y = $matches[3]

        # Create folder structure
        $tilePath = Join-Path $OutputDir "$z\$x"
        if (-not (Test-Path $tilePath)) {
            New-Item -ItemType Directory -Path $tilePath | Out-Null
        }

        # Destination file
        $outFile = Join-Path $tilePath "$y.pbf"

        # Skip if already exists
        if (Test-Path $outFile) {
            Write-Host "[$downloaded/$($urls.Count)] Already exists: $z/$x/$y"
            $downloaded++
            continue
        }

        # Download with retry logic
        $retries = 3
        $success = $false

        while ($retries -gt 0 -and -not $success) {
            try {
                Write-Host "[$downloaded/$($urls.Count)] Downloading: $z/$x/$y"
                Invoke-WebRequest -Uri $url -OutFile $outFile -ErrorAction Stop -TimeoutSec 30
                $success = $true
                $downloaded++
                Write-Host "  [OK] Downloaded to: $z/$x/$y.pbf"
            }
            catch {
                $retries--
                if ($retries -gt 0) {
                    Write-Host "  [RETRY] Failed, retrying... ($retries left)"
                    Start-Sleep -Seconds 2
                }
                else {
                    Write-Host "  [FAIL] Failed after 3 retries"
                    $failed++
                }
            }
        }
    }
    else {
        Write-Host "[WARN] Could not parse URL: $url"
        $failed++
    }
}

Write-Host "`n=== Download Complete ==="
Write-Host "Downloaded: $downloaded"
Write-Host "Failed: $failed"
Write-Host "Output directory: $OutputDir"
Write-Host "`nTile structure created at: $OutputDir\Z\X\Y.pbf"
