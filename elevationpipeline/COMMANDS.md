# Elevation Pipeline: Command Reference

## One-Liner (Full Pipeline)

```bash
# Download 1m TIFF list, unzip NHD, then:
python terrain-dem-pipeline-single-dem.py --dem PA-1m.txt --gpkg NHD_H_Pennsylvania_State_GPKG/NHD_H_Pennsylvania_State_GPKG.gpkg --state pa --buffer 500 && \
gdal2tiles.py --mbtiles pa-dem/*-merged.tiff pa-terrain-dem.mbtiles && \
pmtiles convert pa-terrain-dem.mbtiles pa-terrain-dem.pmtiles && \
npx wrangler r2 object put v1-watrways-data-pmtiles/pa-terrain-dem.pmtiles --file pa-terrain-dem.pmtiles
```

---

## Step-by-Step

### Prerequisites
```bash
# Install Python packages
pip install rasterio shapely geopandas numpy Pillow

# Install GDAL (platform-specific)
# macOS
brew install gdal

# Ubuntu
sudo apt-get install gdal-bin

# Windows (Conda)
conda install gdal

# Verify GDAL installation
gdal_translate --version
gdalbuildvrt --version
gdal2tiles.py --help
```

### Input Preparation
```bash
# Download 1m TIFF URLs from USGS 3DEP
# https://www.usgs.gov/3dep
# Save to: PA-1m.txt (one URL per line)

# Download NHD for your state
# https://www.usgs.gov/national-hydrography
# Extract: NHD_H_Pennsylvania_State_GPKG.zip
# Creates: NHD_H_Pennsylvania_State_GPKG/NHD_H_Pennsylvania_State_GPKG.gpkg

unzip NHD_H_Pennsylvania_State_GPKG.zip
ls NHD_H_Pennsylvania_State_GPKG/NHD_H_Pennsylvania_State_GPKG.gpkg
```

### Phase 1: Clip & Filter
```bash
# Run the main pipeline script
python terrain-dem-pipeline-single-dem.py \
  --dem PA-1m.txt \
  --gpkg NHD_H_Pennsylvania_State_GPKG/NHD_H_Pennsylvania_State_GPKG.gpkg \
  --state pa \
  --buffer 500

# Output: pa-dem/*-merged.tiff (merged clipped GeoTIFF)
```

### Phase 2: Tile
```bash
# Generate tile pyramid z10–15
# (Auto-downsamples z10–12 from 1m detail)
gdal2tiles.py --mbtiles pa-dem/*-merged.tiff pa-terrain-dem.mbtiles

# Verify output
ls -lh pa-terrain-dem.mbtiles
sqlite3 pa-terrain-dem.mbtiles "SELECT COUNT(*) FROM tiles;"
```

### Phase 3: Convert to PMTiles
```bash
# Convert MBTiles to PMTiles
pmtiles convert pa-terrain-dem.mbtiles pa-terrain-dem.pmtiles

# Verify
ls -lh pa-terrain-dem.pmtiles
file pa-terrain-dem.pmtiles
```

### Phase 4: Deploy to R2
```bash
# Authenticate with Wrangler (one-time)
npx wrangler login

# Upload to R2
npx wrangler r2 object put v1-watrways-data-pmtiles/pa-terrain-dem.pmtiles \
  --file pa-terrain-dem.pmtiles

# Verify upload
npx wrangler r2 object list v1-watrways-data-pmtiles/pa-terrain-dem.pmtiles

# Get public R2 URL
npx wrangler r2 object get v1-watrways-data-pmtiles/pa-terrain-dem.pmtiles \
  --file /dev/null --public-url  # Or check your R2 bucket URL
```

### Phase 5: Configure Environment
```bash
# Add to .env.local (Next.js project)
echo "NEXT_PUBLIC_LAND_TOPOGRAPHY_URLS=https://r2-url-here/v1-watrways-data-pmtiles/pa-terrain-dem.pmtiles" >> .env.local

# Or manually edit .env.local:
# NEXT_PUBLIC_LAND_TOPOGRAPHY_URLS=https://your-r2-public-domain/v1-watrways-data-pmtiles/pa-terrain-dem.pmtiles
```

### Phase 6: MapLibre Integration
```javascript
// In your component (e.g., src/components/map.js)
import { useEffect } from 'react';

export default function Map() {
  useEffect(() => {
    const map = /* your map instance */;
    
    map.addSource("terrain", {
      type: "raster-dem",
      url: `pmtiles://${process.env.NEXT_PUBLIC_LAND_TOPOGRAPHY_URLS}`,
      encoding: "mapbox",
      tileSize: 256,
      maxzoom: 15,
    });

    map.setTerrain({
      source: "terrain",
      exaggeration: 2.5,  // Adjust for visibility
    });
  }, []);

  return <div id="map" />;
}
```

---

## Tuning

### Larger Shoreline Buffer
```bash
# Default 500m might be too small for wide buffers
python terrain-dem-pipeline-single-dem.py \
  --dem PA-1m.txt \
  --gpkg NHD_H_Pennsylvania_State_GPKG/NHD_H_Pennsylvania_State_GPKG.gpkg \
  --state pa \
  --buffer 1000  # 1km buffer
```

### Smaller Buffer (Faster Processing)
```bash
# Tighter buffer = fewer pixels = faster & smaller
python terrain-dem-pipeline-single-dem.py \
  --dem PA-1m.txt \
  --gpkg NHD_H_Pennsylvania_State_GPKG/NHD_H_Pennsylvania_State_GPKG.gpkg \
  --state pa \
  --buffer 250   # 250m buffer
```

### Different State
```bash
# For New York instead of PA
python terrain-dem-pipeline-single-dem.py \
  --dem NY-1m.txt \
  --gpkg NHD_H_New_York_State_GPKG/NHD_H_New_York_State_GPKG.gpkg \
  --state ny

# Then rename outputs:
mv ny-terrain-dem.pmtiles ny-terrain-dem.pmtiles
```

---

## Debugging

### Check TIFF metadata
```bash
gdalinfo https://prd-tnm.s3.amazonaws.com/... | head -20
```

### Check NHD geometry
```bash
ogrinfo NHD_H_Pennsylvania_State_GPKG.gpkg NHDWaterbody | head -30
```

### Check script progress
```bash
# Monitor in real-time
tail -f /path/to/output.log

# Or run with verbose output
python terrain-dem-pipeline-single-dem.py ... 2>&1 | tee pipeline.log
```

### Verify PMTiles
```bash
# Check PMTiles metadata
pmtiles info pa-terrain-dem.pmtiles

# List zoom levels
pmtiles show pa-terrain-dem.pmtiles | grep zoom

# Extract tile count
pmtiles stats pa-terrain-dem.pmtiles
```

### MapLibre testing
```javascript
// Check if terrain source is loaded
map.on('load', () => {
  console.log('Sources:', Object.keys(map.getStyle().sources));
  console.log('Terrain:', map.getTerrain());
});

// Test at different zoom levels
map.on('zoom', () => {
  const z = map.getZoom();
  console.log(`Zoom ${z}: Loading tiles...`);
});
```

---

## Cleanup

### Remove temporary files
```bash
rm -rf pa-dem/           # Clipped GeoTIFFs
rm -rf *-merged.tiff    # Merged TIFF
rm -rf pa-terrain-dem.mbtiles
```

### Keep only final output
```bash
# Final artifact:
ls -lh pa-terrain-dem.pmtiles

# Should be: ~700MB–1.5GB
```

---

## Performance Monitoring

### Track progress
```bash
# Check temporary directory size
du -sh pa-dem/

# Estimate final size (should be ~3–4× compression)
du -sh pa-dem/* | sort -h
```

### GDAL memory usage
```bash
# Monitor gdal2tiles memory
top -p $(pgrep -f gdal2tiles)

# Or set memory limit
export GDAL_CACHEMAX=512  # MB
gdal2tiles.py ...
```

---

## Troubleshooting Commands

```bash
# GDAL not found?
which gdal_translate
which gdalbuildvrt
which gdal2tiles.py

# Python packages?
pip show rasterio geopandas shapely

# TIFF readable?
gdalinfo PA-1m-TIFF-URL 2>&1 | grep -E "Size|Type|CRS"

# NHD file valid?
ogrinfo NHD_H_Pennsylvania_State_GPKG.gpkg -so

# PMTiles created?
file pa-terrain-dem.pmtiles
pmtiles info pa-terrain-dem.pmtiles

# R2 upload successful?
npx wrangler r2 object list v1-watrways-data-pmtiles/ | grep pa-terrain
```

---

## Quick Reference

| Command | Purpose |
|---------|---------|
| `python terrain-dem-pipeline-single-dem.py ...` | Main pipeline |
| `gdal2tiles.py --mbtiles ...` | Generate tiles |
| `pmtiles convert ...` | Convert to PMTiles |
| `npx wrangler r2 object put ...` | Upload to R2 |
| `gdalinfo ...` | Check TIFF metadata |
| `ogrinfo ...` | Check shapefile/GeoPackage |
| `pmtiles info ...` | Check PMTiles |
| `pmtiles show ...` | List PMTiles contents |

---

## Expected Output Files

```
pa-terrain-dem.pmtiles          (~700MB–1.5GB)
├─ z10 tiles (coarse overview)
├─ z11 tiles (coarse overview)
├─ z12 tiles (coarse overview)
├─ z13 tiles (lake detail)
├─ z14 tiles (lake detail)
└─ z15 tiles (max detail)
```

All zooms in one file. Ready to serve from R2.
