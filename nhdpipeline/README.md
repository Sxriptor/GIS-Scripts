# NHD Pipeline

Extract NHD (National Hydrography Dataset) GeoPackage files and generate JSON output for waterbodies, flowlines, and pre-computed connections (inflows/outflows/upstream/downstream).

Cross-platform: Mac, Windows, Linux. No PowerShell, no dependencies on GDAL (ogr2ogr) or external tools.

## Setup

### Prerequisites

- Node.js 16+ 
- Unzipped NHD GeoPackage files in the working directory

### Install

```bash
cd nhdpipeline
npm install
```

## Usage

Place unzipped NHD GeoPackage folders in the same directory, then run:

```bash
node index.js
```

The script will:
1. Auto-detect all `NHD_H_*_State_GPKG.gpkg` files
2. Extract state name (Pennsylvania → `pa`, New York → `ny`, etc.)
3. For each state, output to `output/`:
   - `{state}_flowline.json` — all flowline records (attributes only)
   - `{state}_waterbody.json` — all waterbody records
   - `{state}_waterbody_connections.json` — inflows/outflows per waterbody
   - `{state}_flowline_connections.json` — upstream/downstream per flowline

## Directory Structure

```
nhdpipeline/
├── index.js
├── package.json
├── output/              ← Generated JSON files
│   ├── pa_flowline.json
│   ├── pa_waterbody.json
│   ├── pa_waterbody_connections.json
│   └── pa_flowline_connections.json
└── README.md

# At project root:
NHD_H_Pennsylvania_State_GPKG/
└── NHD_H_Pennsylvania_State_GPKG.gpkg

NHD_H_New_York_State_GPKG/
└── NHD_H_New_York_State_GPKG.gpkg
```

## Output Format

### Waterbody Connections

```json
{
  "permanent_id_of_lake": [
    {
      "permanent_identifier": "...",
      "gnis_name": "Stream A",
      "streamorder": 3,
      "lengthkm": 5.2,
      "connection_type": "inflow"
    },
    {
      "permanent_identifier": "...",
      "gnis_name": "Stream B",
      "streamorder": 4,
      "lengthkm": 10.5,
      "connection_type": "outflow"
    }
  ]
}
```

### Flowline Connections

```json
{
  "permanent_id_of_river": {
    "upstream": ["id1", "id2", "id3"],
    "downstream": ["id4", "id5"]
  }
}
```

## Integration

Upload the JSON files to R2 (Cloudflare) with a structure like:

```
v1-watrways-data-nhd/
├── pa_flowline.json
├── pa_waterbody.json
├── pa_waterbody_connections.json
└── pa_flowline_connections.json
```

Then fetch from the API:

```javascript
// Fetch waterbody connections from R2
const connections = await fetch(
  `https://r2-url.com/pa_waterbody_connections.json`
).then(r => r.json());

const waterbodyConnections = connections[waterbodyId];
```

## PMTiles Generation

For tile rendering, see the separate `build-nhd-pmtiles.ps1` script (still PowerShell for now, uses GDAL + tippecanoe).

Future: Node.js cross-platform version using `@mapbox/tileset` or similar.

## Troubleshooting

**"better-sqlite3 not found"**
```bash
npm install --build-from-source
```

**"No GPKG files found"**
- Ensure GeoPackage files are unzipped and named `NHD_H_*_State_GPKG.gpkg`
- Check they're in the current working directory or subdirectories

**Out of memory**
- Increase Node heap: `node --max-old-space-size=4096 index.js`

## Notes

- Geometry columns are intentionally skipped (use PMTiles for rendering)
- Pre-computed connections are limited to `innetwork=1` records
- Upstream/downstream traversal depth limited to 150 levels
