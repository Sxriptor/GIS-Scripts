#!/usr/bin/env python3
"""
build_hillshade.py

Reads depth_points.json (from extract_depth_points.js), builds a bathymetric
DEM per tile via linear interpolation, computes hillshade, and writes raster
PNG tiles into an MBTiles file.

Usage:
    python build_hillshade.py [depth_points.json] [hillshade.mbtiles]

Then convert to PMTiles:
    pmtiles.exe convert hillshade.mbtiles depth-hillshade.pmtiles

Requires:
    pip install numpy scipy Pillow
"""

import json
import math
import sqlite3
import os
import sys
import io
import glob
import subprocess
import multiprocessing as mp

import numpy as np
from scipy.interpolate import griddata
from PIL import Image

# ── tuneable constants ────────────────────────────────────────────────────────
TILE_SIZE  = 256
BUFFER     = 1      # neighbor tiles pulled in for edge continuity
Z_FACTOR   = 60     # vertical exaggeration — raise for more drama, lower to flatten
AZIMUTH    = 315    # light source direction in degrees (NW)
ALTITUDE   = 45     # light source angle above horizon
ALPHA      = 220    # tile opacity 0-255
MIN_PTS    = 6      # skip tile if fewer than this many depth points
WORKERS    = max(1, mp.cpu_count() - 1)  # leave one core for OS / DB writes
# ─────────────────────────────────────────────────────────────────────────────


def tile_bbox(z, x, y):
    n = 2 ** z
    min_lon = x / n * 360 - 180
    max_lon = (x + 1) / n * 360 - 180
    max_lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / n))))
    min_lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (y + 1) / n))))
    return min_lon, min_lat, max_lon, max_lat


def compute_hillshade(dem, px_size_x_m, px_size_y_m):
    az  = math.radians(360 - AZIMUTH + 90)
    alt = math.radians(ALTITUDE)

    dy_raw, dx_raw = np.gradient(dem)
    dx = dx_raw / px_size_x_m
    dy = dy_raw / px_size_y_m

    slope  = np.arctan(Z_FACTOR * np.sqrt(dx ** 2 + dy ** 2))
    aspect = np.arctan2(dy, -dx)

    hs = (math.cos(alt) * np.cos(slope) +
          math.sin(alt) * np.sin(slope) * np.cos(az - aspect))
    return np.clip(hs, 0, 1)


def depth_color(t_grid):
    stops_t = np.array([0.0,  0.25, 0.55, 1.0])
    stops_r = np.array([160,  60,   20,   8  ], dtype=float)
    stops_g = np.array([210,  140,  70,   25 ], dtype=float)
    stops_b = np.array([245,  215,  160,  80 ], dtype=float)

    r = np.interp(t_grid.ravel(), stops_t, stops_r).reshape(t_grid.shape)
    g = np.interp(t_grid.ravel(), stops_t, stops_g).reshape(t_grid.shape)
    b = np.interp(t_grid.ravel(), stops_t, stops_b).reshape(t_grid.shape)
    return r, g, b


def render_worker(args):
    """Runs in a worker process. Receives pre-gathered numpy arrays."""
    z, tx, ty, lon_arr, lat_arr, dep_arr = args

    if len(lon_arr) < MIN_PTS:
        return None

    min_lon, min_lat, max_lon, max_lat = tile_bbox(z, tx, ty)

    grid_lon = np.linspace(min_lon, max_lon, TILE_SIZE)
    grid_lat = np.linspace(max_lat, min_lat, TILE_SIZE)
    gx, gy   = np.meshgrid(grid_lon, grid_lat)

    pts  = np.column_stack([lon_arr, lat_arr])
    vals = dep_arr.astype(float)

    try:
        dem = griddata(pts, vals, (gx, gy), method="linear")
    except Exception:
        dem = np.full((TILE_SIZE, TILE_SIZE), np.nan)
    nan_mask = np.isnan(dem)
    if nan_mask.all():
        try:
            dem = griddata(pts, vals, (gx, gy), method="nearest")
            nan_mask = np.isnan(dem)
        except Exception:
            return None
    if nan_mask.any():
        try:
            dem[nan_mask] = griddata(pts, vals, (gx[nan_mask], gy[nan_mask]), method="nearest")
        except Exception:
            dem[nan_mask] = np.nanmean(dem) if not nan_mask.all() else 0

    center_lat  = (min_lat + max_lat) / 2
    px_size_x_m = (max_lon - min_lon) / TILE_SIZE * 111320 * math.cos(math.radians(center_lat))
    px_size_y_m = (max_lat - min_lat) / TILE_SIZE * 110540

    hs = compute_hillshade(dem, px_size_x_m, px_size_y_m)

    max_depth = max(float(vals.max()), 0.01)
    t_grid    = np.clip(dem / max_depth, 0, 1)
    r, g, b   = depth_color(t_grid)
    factor    = 0.35 + 0.65 * hs

    rgba = np.zeros((TILE_SIZE, TILE_SIZE, 4), dtype=np.uint8)
    rgba[:, :, 0] = np.clip(r * factor, 0, 255).astype(np.uint8)
    rgba[:, :, 1] = np.clip(g * factor, 0, 255).astype(np.uint8)
    rgba[:, :, 2] = np.clip(b * factor, 0, 255).astype(np.uint8)
    rgba[:, :, 3] = ALPHA

    img = Image.fromarray(rgba, "RGBA")
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return (z, tx, ty, buf.getvalue())


def gather_points(all_points, z, tx, ty):
    """Collect depth points from tile + BUFFER-wide neighborhood."""
    lons, lats, deps = [], [], []
    for dx in range(-BUFFER, BUFFER + 1):
        for dy in range(-BUFFER, BUFFER + 1):
            key = f"{z}/{tx + dx}/{ty + dy}"
            pts = all_points.get(key)
            if pts:
                for p in pts:
                    lons.append(p["lon"])
                    lats.append(p["lat"])
                    deps.append(p["depth"])
    return np.array(lons), np.array(lats), np.array(deps)


def process_hillshade(depth_json, output_mbtiles, pmtiles_exe=None):
    """Process a single depth_points.json file and generate hillshade MBTiles + PMTiles."""
    print(f"\n{'='*70}")
    print(f"Processing: {depth_json}")
    print(f"{'='*70}")

    print(f"Loading {depth_json} ...")
    with open(depth_json) as f:
        all_points = json.load(f)

    if not all_points:
        print("No depth points found — skipping.")
        return False

    zooms: dict[int, list[tuple[int, int]]] = {}
    for key in all_points:
        z, x, y = map(int, key.split("/"))
        zooms.setdefault(z, []).append((x, y))

    # Pre-gather neighbor points for every tile (in main process, before forking)
    print(f"Pre-gathering neighbor points for all tiles ...")
    work = []
    for z, tiles in sorted(zooms.items()):
        for tx, ty in tiles:
            lons, lats, deps = gather_points(all_points, z, tx, ty)
            if len(lons) >= MIN_PTS:
                work.append((z, tx, ty, lons, lats, deps))

    print(f"Rendering {len(work)} tiles across {WORKERS} workers ...")

    if os.path.exists(output_mbtiles):
        os.remove(output_mbtiles)

    db = sqlite3.connect(output_mbtiles)
    db.execute("CREATE TABLE metadata (name TEXT, value TEXT)")
    db.execute("CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB)")
    db.execute("CREATE UNIQUE INDEX tile_index ON tiles (zoom_level, tile_column, tile_row)")
    for name, val in [
        ("name",        "depth-hillshade"),
        ("format",      "png"),
        ("type",        "overlay"),
        ("description", "Bathymetric relief shading"),
    ]:
        db.execute("INSERT INTO metadata VALUES (?,?)", (name, val))

    total = 0
    with mp.Pool(WORKERS) as pool:
        for result in pool.imap_unordered(render_worker, work, chunksize=4):
            if result is None:
                continue
            z, tx, ty, png = result
            tms_y = (2 ** z) - 1 - ty
            db.execute(
                "INSERT OR REPLACE INTO tiles VALUES (?,?,?,?)",
                (z, tx, tms_y, sqlite3.Binary(png)),
            )
            total += 1
            if total % 50 == 0:
                db.commit()
                print(f"  {total} / {len(work)} tiles written ...")

    db.commit()
    db.close()
    print(f"Done — {total} tiles → {output_mbtiles}")

    # Convert to PMTiles if pmtiles.exe is provided
    if pmtiles_exe and os.path.exists(pmtiles_exe):
        output_pmtiles = output_mbtiles.replace(".mbtiles", ".pmtiles")
        print(f"Converting to PMTiles...")
        try:
            subprocess.run(
                [pmtiles_exe, "convert", output_mbtiles, output_pmtiles],
                check=True
            )
            print(f"Success: {output_pmtiles}")
            return True
        except subprocess.CalledProcessError as e:
            print(f"ERROR converting to PMTiles: {e}")
            return False
    else:
        print(f"To convert to PMTiles: pmtiles.exe convert {output_mbtiles} {output_mbtiles.replace('.mbtiles', '.pmtiles')}")
        return True


def main():
    # States to skip
    skip_states = {"ar", "al", "ms", "nc", "nh", "oh", "mi", "mn", "ny", "gsc", "pa"}

    # Check for -all flag
    if len(sys.argv) > 1 and sys.argv[1] == "-all":
        print("Finding all *-depth_points.json files...")
        depth_files = sorted(glob.glob("*-depth_points.json"))

        if not depth_files:
            print("ERROR: No *-depth_points.json files found")
            sys.exit(1)

        print(f"Found {len(depth_files)} files\n")

        # Check for pmtiles.exe
        pmtiles_exe = r"C:\Users\coler\Downloads\go-pmtiles_1.30.3_Windows_x86_64\pmtiles.exe"
        if not os.path.exists(pmtiles_exe):
            print(f"WARNING: pmtiles.exe not found at {pmtiles_exe}")
            print("MBTiles will be created but not converted to PMTiles")
            pmtiles_exe = None

        # Process each file
        success_count = 0
        skipped_count = 0
        for depth_json in depth_files:
            # Extract state code: "PA-depth_points.json" → "pa"
            state = depth_json.split("-")[0].lower()
            output_mbtiles = f"{state}-hillshade.mbtiles"
            output_pmtiles = f"{state}-hillshade.pmtiles"

            # Skip if in skip list or PMTiles already exists
            if state in skip_states:
                print(f"Skipping {state.upper()}: in skip list")
                skipped_count += 1
                continue

            if os.path.exists(output_pmtiles):
                print(f"Skipping {state.upper()}: {output_pmtiles} already exists")
                skipped_count += 1
                continue

            if process_hillshade(depth_json, output_mbtiles, pmtiles_exe):
                success_count += 1

        print(f"\n{'='*70}")
        print(f"Summary: Processed {success_count}/{len(depth_files)} files, skipped {skipped_count}")
        print(f"{'='*70}")

    # Check for --N flag (batch number processing)
    elif len(sys.argv) > 1 and sys.argv[1].startswith("--"):
        try:
            batch_num = int(sys.argv[1][2:])  # Extract number from --1, --2, etc.
        except ValueError:
            print("ERROR: Usage: python build_hillshade.py --N (where N is batch number: 1, 2, 3, ...)")
            sys.exit(1)

        print(f"Finding all *-depth_points.json files...")
        depth_files = sorted(glob.glob("*-depth_points.json"))

        if not depth_files:
            print("ERROR: No *-depth_points.json files found")
            sys.exit(1)

        # Filter out skip_states
        depth_files = [f for f in depth_files if f.split("-")[0].lower() not in skip_states]
        print(f"Found {len(depth_files)} files (after filtering skips)\n")

        # Split into batches of 6
        batch_size = 6
        start_idx = (batch_num - 1) * batch_size
        end_idx = start_idx + batch_size
        batch_files = depth_files[start_idx:end_idx]

        if not batch_files:
            print(f"ERROR: Batch {batch_num} is out of range")
            print(f"Total batches available: {(len(depth_files) + batch_size - 1) // batch_size}")
            sys.exit(1)

        print(f"Processing batch {batch_num} ({len(batch_files)} files)\n")

        # Check for pmtiles.exe
        pmtiles_exe = r"C:\Users\coler\Downloads\go-pmtiles_1.30.3_Windows_x86_64\pmtiles.exe"
        if not os.path.exists(pmtiles_exe):
            print(f"WARNING: pmtiles.exe not found at {pmtiles_exe}")
            pmtiles_exe = None

        # Process batch
        success_count = 0
        for depth_json in batch_files:
            state = depth_json.split("-")[0].lower()
            output_mbtiles = f"{state}-hillshade.mbtiles"
            output_pmtiles = f"{state}-hillshade.pmtiles"

            # Skip if PMTiles already exists
            if os.path.exists(output_pmtiles):
                print(f"Skipping {state.upper()}: {output_pmtiles} already exists")
                continue

            if process_hillshade(depth_json, output_mbtiles, pmtiles_exe):
                success_count += 1

        total_batches = (len(depth_files) + batch_size - 1) // batch_size
        print(f"\n{'='*70}")
        print(f"Batch {batch_num}/{total_batches}: Processed {success_count}/{len(batch_files)} files")
        if batch_num < total_batches:
            print(f"Next: --{batch_num + 1}")
        print(f"{'='*70}")

    else:
        # Single file mode (original behavior)
        depth_json = sys.argv[1] if len(sys.argv) > 1 else "depth_points.json"
        output_mbtiles = sys.argv[2] if len(sys.argv) > 2 else "hillshade.mbtiles"
        process_hillshade(depth_json, output_mbtiles)


if __name__ == "__main__":
    main()
