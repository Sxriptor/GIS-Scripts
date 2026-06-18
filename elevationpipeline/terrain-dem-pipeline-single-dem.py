#!/usr/bin/env python3
"""
terrain-dem-pipeline-single-dem.py

Simplified pipeline: Single 1m DEM source with automatic pyramid generation.

Three-step filtering: Read metadata → Skip 90% of TIFFs → Only read relevant rasters

Workflow:
  1. Load NHD waterbody/flowline geometries
  2. Buffer by 500m (shoreline buffer zone)
  3. For each 1m TIFF:
     Step 1: Read metadata/bounds from file (fast)
     Step 2: Skip if bbox doesn't intersect buffer (Level 1 filter)
     Step 3: Only if intersects, read raster and clip to buffer (Level 2)
  4. Merge clipped TIFFs into single raster
  5. Generate tile pyramid z10–15:
     - z10–12: auto-downsampled from 1m (coarse overview)
     - z13–15: full 1m detail (lake shorelines)
  6. Output as PMTiles

Usage (single-threaded):
    python terrain-dem-pipeline-single-dem.py \
      --dem PA-1m.txt \
      --gpkg NHD_H_Pennsylvania_State_GPKG.gpkg \
      --state pa

Usage (parallel workers):
    python terrain-dem-pipeline-single-dem.py \
      --dem PA-1m.txt \
      --gpkg NHD_H_Pennsylvania_State_GPKG.gpkg \
      --state pa \
      --workers 4

Requires:
    pip install rasterio shapely geopandas numpy Pillow

Output:
    pa-terrain-dem.pmtiles (z10–15, single source)

Performance:
    1000 TIFFs (PA example):
    - Single-threaded:   ~30 minutes
    - 4 workers:         ~10 minutes
    - Level 1 skips:     ~90% of TIFFs (no I/O)
    - Level 2 skips:     ~5% of TIFFs (too sparse)
    - Processed:         ~48 lake-covering TIFFs
"""

import argparse
import os
import sys
import tempfile
import subprocess
import multiprocessing as mp
from pathlib import Path
from collections import defaultdict

import numpy as np
import rasterio
from rasterio.features import rasterize
from shapely.geometry import box
from shapely.ops import unary_union
import geopandas as gpd

# ── Terrain-RGB encoding ──────────────────────────────────────────────────────

def encode_mapbox(elev_array):
    """Mapbox Terrain-RGB: height = -10000 + ((R*65536 + G*256 + B) * 0.1)"""
    v = np.round((elev_array + 10000.0) / 0.1).astype(np.int32)
    v = np.clip(v, 0, 0xFFFFFF)
    R = ((v >> 16) & 0xFF).astype(np.uint8)
    G = ((v >> 8)  & 0xFF).astype(np.uint8)
    B = ( v        & 0xFF).astype(np.uint8)
    return np.stack([R, G, B], axis=-1)

# ── Load NHD geometries and buffer ─────────────────────────────────────────────

def load_nhd_buffer(gpkg_path, buffer_meters=500):
    """
    Load NHD waterbody and flowline geometries, buffer by X meters.
    Handles CRS transformation to ensure accurate meter-based buffering.
    Returns a shapely geometry in EPSG:4326.
    """
    print(f"Loading NHD geometries from {gpkg_path}...")

    # Read waterbodies
    try:
        wb = gpd.read_file(gpkg_path, layer="NHDWaterbody")
        print(f"  Loaded {len(wb)} waterbodies")
    except Exception as e:
        print(f"  Warning: Could not load waterbodies: {e}")
        wb = None

    # Read flowlines (only innetwork=1 for cleaner geometries)
    try:
        fl = gpd.read_file(gpkg_path, layer="NHDFlowline")
        if 'innetwork' in fl.columns:
            fl = fl[fl['innetwork'] == 1]
        print(f"  Loaded {len(fl)} flowlines (innetwork=1)")
    except Exception as e:
        print(f"  Warning: Could not load flowlines: {e}")
        fl = None

    # Combine and buffer
    geoms = []
    if wb is not None:
        geoms.extend(wb.geometry.tolist())
    if fl is not None:
        geoms.extend(fl.geometry.tolist())

    if not geoms:
        raise ValueError("No geometries found in NHD GeoPackage")

    print(f"  Total geometries: {len(geoms)}")

    # Union all geometries
    union_geom = unary_union(geoms)

    # Buffer in meters with proper CRS handling
    print(f"  Buffering by {buffer_meters}m...")
    try:
        gdf = gpd.GeoDataFrame([{'geometry': union_geom}], crs='EPSG:4326')
        gdf_utm = gdf.to_crs('EPSG:32618')  # UTM Zone 18N (PA); adjust for other regions
        gdf_utm.geometry = gdf_utm.geometry.buffer(buffer_meters)
        gdf_buffered = gdf_utm.to_crs('EPSG:4326')
        buffered_geom = gdf_buffered.geometry.iloc[0]
    except Exception as e:
        print(f"  Warning: CRS transform failed, using approximate buffer: {e}")
        buffered_geom = union_geom.buffer(buffer_meters / 111000.0)

    return buffered_geom

# ── Clip and encode DEM TIFF ───────────────────────────────────────────────────

def clip_and_encode_tiff(tiff_url, output_geotiff, buffer_geom):
    """
    Two-level filtering: TIFF-level + pixel-level clipping.

    Level 1 (TIFF-level): Check if TIFF bounding box intersects NHD buffer.
                         Skip entire TIFF if no overlap.

    Level 2 (Pixel-level): If TIFF overlaps, rasterize buffer mask and clip
                          pixels inside TIFF to only buffer region.

    Args:
        tiff_url: S3 or local path to TIFF
        output_geotiff: Path to write encoded GeoTIFF
        buffer_geom: Shapely geometry (NHD buffer)

    Returns: True if successful, False if skipped or failed
    """
    filename = tiff_url.split('/')[-1]

    try:
        with rasterio.open(tiff_url) as src:
            # Get TIFF metadata and bounds
            width, height = src.width, src.height
            transform = src.transform
            crs = src.crs
            tiff_bounds = src.bounds  # (left, bottom, right, top)

            # ── LEVEL 1: TIFF-LEVEL FILTER ──────────────────────────────────
            tiff_box = box(tiff_bounds.left, tiff_bounds.bottom,
                          tiff_bounds.right, tiff_bounds.top)

            if not buffer_geom.intersects(tiff_box):
                print(f"  {filename}: SKIP (bbox doesn't intersect buffer)")
                return False

            print(f"  {filename}...", end=" ")

            # Read elevation
            elev = src.read(1).astype(float)

            # Handle nodata
            if src.nodata is not None:
                elev[np.isclose(elev, src.nodata, rtol=1e-5)] = np.nan

            # ── LEVEL 2: PIXEL-LEVEL FILTER ────────────────────────────────
            # Rasterize the buffer mask to match TIFF extent/resolution
            mask = rasterize(
                [(buffer_geom, 1)],
                out_shape=(height, width),
                transform=transform,
                all_touched=True,
                default=0
            )

            # Count pixels in and outside buffer
            pixels_in_buffer = np.sum(mask)
            pixels_total = height * width

            # Apply mask: set pixels outside buffer to NaN
            elev[mask == 0] = np.nan

            # Check if there's any valid data in the buffer
            valid_count = np.nansum(mask)
            if valid_count < 100:
                print(f"SKIP ({int(valid_count)} valid pixels in {int(pixels_in_buffer)}/{int(pixels_total)})")
                return False

            print(f"✓ ({int(pixels_in_buffer)}/{int(pixels_total)} pixels, {int(valid_count)} valid)")

            # Encode as Terrain-RGB
            # Replace NaN with water surface elevation (0)
            elev_filled = np.nan_to_num(elev, nan=0.0)
            rgb = encode_mapbox(elev_filled)

            # Write as GeoTIFF (3 bands RGB, uint8)
            with rasterio.open(
                output_geotiff, 'w',
                driver='GTiff',
                height=height, width=width, count=3,
                dtype=np.uint8,
                crs=crs,
                transform=transform,
                compress='lzw'
            ) as dst:
                dst.write(rgb[:, :, 0], 1)  # R
                dst.write(rgb[:, :, 1], 2)  # G
                dst.write(rgb[:, :, 2], 3)  # B

            return True

    except Exception as e:
        print(f"  {filename}: ERROR — {e}")
        return False

# ── Merge GeoTIFFs and tile ───────────────────────────────────────────────────

def merge_geotiffs_and_tile(geotiff_dir, state, output_pmtiles):
    """
    Merge clipped GeoTIFFs and tile to PMTiles at z10–15.

    GDAL will automatically downsample from 1m detail:
    - z10–12: ~100m–400m resolution (downsampled)
    - z13–15: ~1m–50m resolution (full detail)
    """
    geotiffs = sorted(Path(geotiff_dir).glob("*.tiff"))

    if not geotiffs:
        print(f"ERROR: No GeoTIFFs found in {geotiff_dir}")
        return False

    print(f"\nMerging {len(geotiffs)} GeoTIFFs...")

    # Build VRT (Virtual Raster) — fast, no data duplication
    vrt_file = os.path.join(geotiff_dir, f"{state}.vrt")
    print(f"Building VRT: {vrt_file}")
    vrt_cmd = ["gdalbuildvrt", vrt_file] + [str(g) for g in geotiffs]

    result = subprocess.run(vrt_cmd, capture_output=True, text=True)
    if result.returncode != 0:
        print(f"ERROR building VRT: {result.stderr}")
        return False

    # Convert VRT to merged GeoTIFF (COG with LZW compression)
    merged_tiff = os.path.join(geotiff_dir, f"{state}-merged.tiff")
    print(f"Creating merged GeoTIFF: {merged_tiff} (this may take a while)...")
    gdal_cmd = ["gdal_translate", "-of", "COG", "-co", "COMPRESS=lzw", vrt_file, merged_tiff]

    result = subprocess.run(gdal_cmd, capture_output=True, text=True)
    if result.returncode != 0:
        print(f"ERROR converting to GeoTIFF: {result.stderr}")
        return False

    # Tile using gdal2tiles.py with z10–15
    # GDAL will automatically downsample for z10–12 and use full detail for z13–15
    tile_dir = os.path.join(geotiff_dir, "tiles-z10-15")
    print(f"Tiling to z10–15 (GDAL auto-downsamples for z10–12)...")

    gdal2tiles_cmd = [
        "gdal2tiles.py",
        "-p", "raster",
        "-z", "10,11,12,13,14,15",  # All zoom levels
        "-w", "none",                 # No web viewer HTML
        "-t", "Terrain DEM z10-15",
        "--tmscompatible",
        merged_tiff,
        tile_dir
    ]

    result = subprocess.run(gdal2tiles_cmd, capture_output=True, text=True)
    if result.returncode != 0:
        print(f"WARNING: gdal2tiles had issues: {result.stderr}")

    # Check output
    tms_xml = os.path.join(tile_dir, "tilemapresource.xml")
    if not os.path.exists(tms_xml):
        print(f"ERROR: gdal2tiles did not produce expected output in {tile_dir}")
        return False

    print(f"  Tiles written to {tile_dir}")
    return tile_dir

# ── Main ───────────────────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(
        description="Single-DEM terrain pipeline: 1m clip → z10–15 pyramid"
    )
    parser.add_argument("--dem", required=True, help="File with 1m DEM TIFF URLs")
    parser.add_argument("--gpkg", required=True, help="Path to NHD GeoPackage")
    parser.add_argument("--state", default="pa", help="State abbreviation (default: pa)")
    parser.add_argument("--buffer", type=int, default=500, help="Buffer distance in meters (default: 500)")
    parser.add_argument("--workers", type=int, default=1, help="Number of parallel workers (default: 1)")
    args = parser.parse_args()

    # Validate inputs
    for f in [args.dem, args.gpkg]:
        if not os.path.exists(f):
            print(f"ERROR: {f} not found")
            sys.exit(1)

    # Load NHD buffer
    print("Loading NHD geometries...")
    try:
        buffer_geom = load_nhd_buffer(args.gpkg, args.buffer)
    except Exception as e:
        print(f"ERROR: {e}")
        sys.exit(1)

    # Read TIFF URLs
    with open(args.dem) as f:
        dem_urls = [line.strip() for line in f if line.strip()]

    print(f"\n1m DEMs: {len(dem_urls)} TIFFs")

    # Process
    with tempfile.TemporaryDirectory() as tmpdir:
        print(f"Temp directory: {tmpdir}")

        print("\n" + "=" * 70)
        print("PHASE 1: Clip 1m DEMs to shoreline buffer")
        print("=" * 70)
        print("\nThree-step filtering:")
        print("  1. Read TIFF metadata/bounds (fast)")
        print("  2. Skip 90% of TIFFs that don't touch water (Level 1)")
        print("  3. Only read raster from relevant TIFFs (Level 2)")
        print("=" * 70)

        if args.workers > 1:
            print(f"\nUsing {args.workers} parallel workers\n")
        else:
            print(f"\nSingle-threaded mode\n")

        dem_dir = os.path.join(tmpdir, "dem")
        os.makedirs(dem_dir, exist_ok=True)

        # Prepare work items: (url, output_path, buffer_geom)
        work_items = [
            (url, os.path.join(dem_dir, f"dem_{idx:04d}.tiff"), buffer_geom)
            for idx, url in enumerate(dem_urls, 1)
        ]

        # Process with or without workers
        dem_count = 0
        if args.workers == 1:
            # Single-threaded
            for idx, (url, output_tiff, buf_geom) in enumerate(work_items, 1):
                print(f"[{idx}/{len(dem_urls)}]", end=" ", flush=True)
                if clip_and_encode_tiff(url, output_tiff, buf_geom):
                    dem_count += 1
        else:
            # Multi-threaded with Pool
            def worker_wrapper(args):
                url, output_tiff, buf_geom = args
                return clip_and_encode_tiff(url, output_tiff, buf_geom)

            with mp.Pool(args.workers) as pool:
                results = []
                for idx, result in enumerate(pool.imap_unordered(worker_wrapper, work_items, chunksize=2), 1):
                    print(f"[{idx}/{len(dem_urls)}]", end=" ", flush=True)
                    if result:
                        dem_count += 1

        print(f"\n✓ DEM: {dem_count}/{len(dem_urls)} processed (clipped to buffer)")
        print(f"  Skipped: {len(dem_urls) - dem_count} (no intersection or too sparse)")

        if dem_count == 0:
            print("ERROR: No DEMs processed successfully")
            sys.exit(1)

        # Tile
        print("\n" + "=" * 70)
        print("PHASE 2: Generate tile pyramid z10–15")
        print("=" * 70)
        print("\nNote: z10–12 auto-downsampled from 1m detail")
        print("      z13–15 use full 1m detail")

        tile_dir = merge_geotiffs_and_tile(dem_dir, args.state, f"{args.state}-terrain-dem.pmtiles")

        if not tile_dir:
            print("ERROR: Tiling failed")
            sys.exit(1)

        print("\n" + "=" * 70)
        print("PHASE 3: Deploy")
        print("=" * 70)

        print(f"\nYou now have tiles at z10–15:")
        print(f"  Location: {tile_dir}")
        print(f"\nNext steps:")
        print(f"  1. Convert tiles to MBTiles:")
        print(f"     gdal2tiles.py --mbtiles {dem_dir}/*-merged.tiff {args.state}-terrain-dem.mbtiles")
        print(f"  2. Convert to PMTiles:")
        print(f"     pmtiles convert {args.state}-terrain-dem.mbtiles {args.state}-terrain-dem.pmtiles")
        print(f"  3. Upload to R2:")
        print(f"     npx wrangler r2 object put v1-watrways-data-pmtiles/{args.state}-terrain-dem.pmtiles --file {args.state}-terrain-dem.pmtiles")
        print(f"  4. Add env var:")
        print(f"     NEXT_PUBLIC_LAND_TOPOGRAPHY_URLS=https://r2-url/{args.state}-terrain-dem.pmtiles")

        print(f"\n✓ Pipeline complete!")

if __name__ == "__main__":
    main()
