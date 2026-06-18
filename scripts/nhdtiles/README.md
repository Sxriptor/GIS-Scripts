# NHD PMTiles Batch Builder

Cross-platform batch processing for NHD GeoPackage files → PMTiles conversion.

## Setup

Organize NHD folders:
```
watrways/
├── nhdpipeline/
│   ├── NHD_H_Alabama_State_GPKG/
│   ├── NHD_H_Georgia_State_GPKG/
│   ├── NHD_H_New_York_State_GPKG/
│   └── ... (all 40+ NHD state folders)
├── scripts/
│   ├── nhdtiles/
│   │   ├── build-nhd-batch.py (this file)
│   │   └── README.md
│   └── build-nhd-pmtiles.ps1
└── nhd_tiles/ (output folder, created automatically)
```

## Usage

### Show help and list all states:
```bash
python3 build-nhd-batch.py
```

### Process batches of 6:
```bash
# Batch 1 (states 1-6)
python3 build-nhd-batch.py --1

# Batch 2 (states 7-12)
python3 build-nhd-batch.py --2

# Batch 3 (states 13-18)
python3 build-nhd-batch.py --3
```

## How it works

1. Auto-detects all `NHD_H_*_State_GPKG` folders in `../nhdpipeline/`
2. Splits them into batches of 6
3. For each state, runs `build-nhd-pmtiles.ps1` with the correct GPKG path
4. Outputs PMTiles to `../../nhd_tiles/`

## Requirements

- Python 3.6+
- PowerShell 5+ (Windows)
- `ogr2ogr` on PATH (GDAL)
- `tippecanoe` on PATH
- WSL with tippecanoe installed (Windows) OR native tippecanoe (Mac/Linux)

## Output

Each batch generates:
- `nhd_{state_code}.pmtiles` (e.g., `nhd_al.pmtiles`, `nhd_ny.pmtiles`)
