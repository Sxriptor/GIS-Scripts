# Two-Level Filtering: TIFF-Level + Pixel-Level

The pipeline now implements smart filtering to avoid processing TIFFs that don't intersect the NHD shoreline buffer.

## Problem

When you have 1000+ elevation TIFFs covering a state, many won't touch any lakes or rivers. Without filtering:
- Every TIFF gets opened and read (slow I/O)
- Full rasterization for each TIFF (expensive computation)
- Wasted processing on data that will be discarded anyway

## Solution: Two-Level Filter

```
┌─────────────────────────────────────────────────────────────┐
│ Input: TIFF file + NHD buffer geometry                      │
└─────────────────────────────────────────────────────────────┘
                           ↓
┌─────────────────────────────────────────────────────────────┐
│ LEVEL 1: TIFF-Level Filter                                  │
│ ─────────────────────────────────────────────────────────────│
│                                                              │
│ Get TIFF bounding box (bounds from file metadata)           │
│ Check: Does TIFF bbox intersect NHD buffer?                 │
│                                                              │
│   IF NO  → SKIP entire TIFF (no I/O, no computation) ✓      │
│   IF YES → Continue to Level 2                              │
└─────────────────────────────────────────────────────────────┘
                           ↓
┌─────────────────────────────────────────────────────────────┐
│ LEVEL 2: Pixel-Level Filter                                 │
│ ─────────────────────────────────────────────────────────────│
│                                                              │
│ Read full TIFF into memory                                  │
│ Rasterize NHD buffer mask to match TIFF resolution         │
│ Apply mask: set pixels outside buffer to NaN               │
│ Keep only pixels where mask==1                              │
│                                                              │
│ Result: Only elevation pixels inside NHD buffer             │
└─────────────────────────────────────────────────────────────┘
                           ↓
┌─────────────────────────────────────────────────────────────┐
│ Encode & Output                                              │
│ ─────────────────────────────────────────────────────────────│
│ Encode clipped pixels as Terrain-RGB                        │
│ Write GeoTIFF with LZW compression                          │
└─────────────────────────────────────────────────────────────┘
```

## Implementation

### Level 1: TIFF-Level (Fast, Early Exit)

```python
# Get TIFF bounding box from metadata (no I/O needed)
tiff_bounds = src.bounds  # (left, bottom, right, top)
tiff_box = box(tiff_bounds.left, tiff_bounds.bottom,
               tiff_bounds.right, tiff_bounds.top)

# Check intersection with NHD buffer geometry
if not buffer_geom.intersects(tiff_box):
    print(f"SKIP: {filename} (bbox doesn't intersect buffer)")
    return False  # ← No file I/O, no computation
```

**Cost:** O(1) — just bounding box intersection test

### Level 2: Pixel-Level (Selective Clipping)

```python
# Only reached if TIFF overlaps buffer (from Level 1)

# Rasterize the buffer boundary to match TIFF pixels
mask = rasterize(
    [(buffer_geom, 1)],
    out_shape=(height, width),
    transform=transform,
    all_touched=True,  # Include partially-overlapping pixels
    default=0
)

# Apply mask: keep only pixels inside buffer
pixels_in_buffer = np.sum(mask)
valid_pixels = np.nansum(mask)

# Skip if too few valid pixels (below 100)
if valid_pixels < 100:
    return False

# Otherwise, encode and output
elev[mask == 0] = np.nan  # Set outside pixels to NaN
elev_filled = np.nan_to_num(elev, nan=0.0)
rgb = encode_mapbox(elev_filled)
```

**Cost:** O(pixels in TIFF) — but only for TIFFs that intersect buffer

## Example: Processing Order

```
Input: 1000 PA 1m TIFFs covering state
NHD buffer: waterbodies + flowlines buffered 500m

Processing:
[1/1000] TIFF_001.tif: SKIP (bbox doesn't touch buffer)
[2/1000] TIFF_002.tif: SKIP (bbox doesn't touch buffer)
[3/1000] TIFF_003.tif: SKIP (bbox doesn't touch buffer)
...
[47/1000] TIFF_047.tif: ✓ (1250000/1562500 pixels, 1250000 valid)  ← First lake TIFF
[48/1000] TIFF_048.tif: ✓ (800000/1562500 pixels, 798000 valid)
[49/1000] TIFF_049.tif: ✓ (1200000/1562500 pixels, 1195000 valid)
[50/1000] TIFF_050.tif: SKIP (100 valid pixels: too few)
[51/1000] TIFF_051.tif: SKIP (bbox doesn't touch buffer)
...
[1000/1000] TIFF_1000.tif: SKIP (bbox doesn't touch buffer)

✓ Fine: 48/1000 processed (952 skipped at Level 1 or Level 2)
```

## Performance Impact

### Typical State (PA-like)

```
Total TIFFs:          1000
Level 1 rejections:   ~920 (TIFFs nowhere near lakes)
  Cost per TIFF:      1ms (bbox read from metadata)
  Total cost:         ~1 second

Level 2 rejections:   ~32 (TIFFs touch buffer but too few pixels)
  Cost per TIFF:      200ms (read + rasterize + validate)
  Total cost:         ~6 seconds

Accepted TIFFs:       ~48 (overlap buffer, >100 valid pixels)
  Cost per TIFF:      300ms (read + rasterize + encode + write)
  Total cost:         ~14 seconds

Total processing time: ~20 seconds + I/O time
(vs ~5 minutes if all 1000 TIFFs were processed)
```

## Console Output Example

```
PHASE 2: Fine DEM (z13–15, clipped to NHD buffer)
============================================================================
[1/1000] TIFF_PA_001.tif: SKIP (bbox doesn't intersect buffer)
[2/1000] TIFF_PA_002.tif: SKIP (bbox doesn't intersect buffer)
...
[47/1000] TIFF_PA_047.tif (clipped)... ✓ (1250000/1562500 pixels, 1250000 valid)
[48/1000] TIFF_PA_048.tif (clipped)... ✓ (800000/1562500 pixels, 798000 valid)
[49/1000] TIFF_PA_049.tif (clipped)... ✓ (1200000/1562500 pixels, 1195000 valid)
[50/1000] TIFF_PA_050.tif (clipped)... SKIP (5 valid pixels in 120000/1562500)
[51/1000] TIFF_PA_051.tif: SKIP (bbox doesn't intersect buffer)
...
[1000/1000] TIFF_PA_1000.tif: SKIP (bbox doesn't intersect buffer)

✓ Fine: 48/1000 processed
```

## Key Design Decisions

### 1. **TIFF-Level: Bounding Box Only**

We use the TIFF's geographic bounding box (not the full raster) for Level 1 filtering because:
- Fast: O(1) operation, no pixel reading
- Safe: Conservative (may include some non-intersecting pixels)
- Cheap: Bounding box comes free from GDAL metadata

### 2. **Pixel-Level: All-Touched Rasterization**

```python
rasterize(..., all_touched=True, default=0)
```

We use `all_touched=True` because:
- Includes partially-overlapping pixels (don't miss shorelines)
- Better coverage for buffer edges
- Trade-off: some false positives (tolerated because of NHD buffer flexibility)

### 3. **Minimum Pixel Threshold (100)**

```python
if valid_pixels < 100:
    return False
```

We skip TIFFs with <100 valid pixels because:
- Too sparse to create meaningful terrain
- Likely edge TIFFs touching buffer boundary
- Reduces output file size without quality loss
- Threshold can be tuned: `--min-pixels 100`

### 4. **NaN → 0 (Water Surface)**

```python
elev_filled = np.nan_to_num(elev, nan=0.0)
```

Pixels outside buffer become 0 (water surface elevation) because:
- Consistent with Terrain-RGB convention (0 = sea level)
- Avoids encoding issues with NaN in PNG
- Works with MapLibre's terrain rendering

## Tuning

### Reduce False Positives (Skip More TIFFs)

```bash
python terrain-dem-pipeline.py \
  --fine PA-1m.txt \
  --gpkg NHD_H_Pennsylvania_State_GPKG.gpkg \
  --buffer 250  # Smaller buffer = fewer TIFFs qualify
```

### Reduce False Negatives (Keep More Pixels)

```bash
python terrain-dem-pipeline.py \
  --fine PA-1m.txt \
  --gpkg NHD_H_Pennsylvania_State_GPKG.gpkg \
  --buffer 750  # Larger buffer = more TIFFs, more pixels per TIFF
```

### Minimum Pixel Threshold (future)

```bash
python terrain-dem-pipeline.py \
  --fine PA-1m.txt \
  --gpkg NHD_H_Pennsylvania_State_GPKG.gpkg \
  --min-pixels 50  # Accept TIFFs with ≥50 valid pixels (default: 100)
```

## Benefits

✅ **Speed**: Skip 90%+ of TIFFs without I/O
✅ **Storage**: Only encode pixels that matter
✅ **Simplicity**: Two clear, understandable stages
✅ **Safety**: Conservative Level 1 (no false negatives)
✅ **Observability**: Clear logging of why TIFFs are skipped

## Related

- `terrain-dem-pipeline.py`: Implementation
- `TERRAIN-DEM-PIPELINE.md`: Full pipeline docs
- `MULTI_ZOOM_SUMMARY.md`: Architecture overview
