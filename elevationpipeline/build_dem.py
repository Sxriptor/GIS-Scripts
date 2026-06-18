#!/usr/bin/env python3
"""
build_dem.py

Reads [state]-depth_points.json, builds a bathymetric DEM tile-by-tile via
linear interpolation, encodes as Terrain-RGB, and writes raster PNG tiles
into an MBTiles file ready for `pmtiles convert`.

Usage:
    python build_dem.py [depth_points.json] [output.mbtiles] [--encoding mapbox|terrarium]

Then convert to PMTiles:
    pmtiles convert PA-depth-dem.mbtiles PA-depth-dem.pmtiles

Requires:
    pip install numpy scipy Pillow

MapLibre usage:
    map.addSource("bathymetry", {
      type: "raster-dem",
      url: "pmtiles://PA-depth-dem.pmtiles",
      encoding: "mapbox"    <-- match --encoding flag
    });
    map.setTerrain({ source: "bathymetry", exaggeration: 3 });

Data convention:
    water surface = 0 elevation
    depth point of 9.1m -> elevation = -9.1
    depth point of 50m  -> elevation = -50
"""

import argparse
import io
import json
import math
import multiprocessing as mp
import os
import sqlite3
import sys

import numpy as np
from PIL import Image
from scipy.interpolate import griddata

# ── tuneable constants ────────────────────────────────────────────────────────
TILE_SIZE = 256
BUFFER    = 2       # neighbor tiles to pull points from (wider than hillshade)
MIN_PTS   = 4       # skip tile if fewer points after gathering neighbors
WORKERS   = max(1, mp.cpu_count() - 1)
# ─────────────────────────────────────────────────────────────────────────────


def tile_bbox(z, x, y):
    n = 2 ** z
    min_lon = x / n * 360 - 180
    max_lon = (x + 1) / n * 360 - 180
    max_lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / n))))
    min_lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (y + 1) / n))))
    return min_lon, min_lat, max_lon, max_lat


def encode_mapbox(elev):
    """
    Mapbox Terrain-RGB: height = -10000 + ((R*65536 + G*256 + B) * 0.1)
    Inverse: v = (elev + 10000) / 0.1
    """
    v = np.round((elev + 10000.0) / 0.1).astype(np.int32)
    v = np.clip(v, 0, 0xFFFFFF)
    R = ((v >> 16) & 0xFF).astype(np.uint8)
    G = ((v >> 8)  & 0xFF).astype(np.uint8)
    B = ( v        & 0xFF).astype(np.uint8)
    return R, G, B


def encode_terrarium(elev):
    """
    Terrarium: height = (R*256 + G + B/256) - 32768
    Inverse: v = (elev + 32768) * 256
    """
    v = np.round((elev + 32768.0) * 256.0).astype(np.int32)
    v = np.clip(v, 0, 0xFFFFFF)
    R = ((v >> 16) & 0xFF).astype(np.uint8)
    G = ((v >> 8)  & 0xFF).astype(np.uint8)
    B = ( v        & 0xFF).astype(np.uint8)
    return R, G, B


def render_worker(args):
    z, tx, ty, lon_arr, lat_arr, dep_arr, encoding = args

    if len(lon_arr) < MIN_PTS:
        return None

    min_lon, min_lat, max_lon, max_lat = tile_bbox(z, tx, ty)

    grid_lon = np.linspace(min_lon, max_lon, TILE_SIZE)
    grid_lat = np.linspace(max_lat, min_lat, TILE_SIZE)  # top → bottom
    gx, gy   = np.meshgrid(grid_lon, grid_lat)

    # depth is positive meters; elevation is negative (surface = 0)
    elevs = -np.abs(dep_arr.astype(float))
    pts   = np.column_stack([lon_arr, lat_arr])

    try:
        dem = griddata(pts, elevs, (gx, gy), method="linear")
    except Exception:
        dem = np.full((TILE_SIZE, TILE_SIZE), np.nan)

    nan_mask = np.isnan(dem)
    if nan_mask.all():
        try:
            dem = griddata(pts, elevs, (gx, gy), method="nearest")
            nan_mask = np.isnan(dem)
        except Exception:
            return None

    if nan_mask.any():
        try:
            dem[nan_mask] = griddata(
                pts, elevs, (gx[nan_mask], gy[nan_mask]), method="nearest"
            )
        except Exception:
            dem[nan_mask] = 0.0

    # clamp — nothing can be above the water surface
    dem = np.minimum(dem, 0.0)

    if encoding == "terrarium":
        R, G, B = encode_terrarium(dem)
    else:
        R, G, B = encode_mapbox(dem)

    rgba = np.stack([R, G, B, np.full_like(R, 255)], axis=-1)
    img  = Image.fromarray(rgba, "RGBA")
    buf  = io.BytesIO()
    img.save(buf, format="PNG")
    return (z, tx, ty, buf.getvalue())


def gather_points(all_points, z, tx, ty):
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


def main():
    parser = argparse.ArgumentParser(
        description="Build bathymetric terrain-RGB MBTiles from depth_points.json"
    )
    parser.add_argument("input_json",     nargs="?", default="depth_points.json")
    parser.add_argument("output_mbtiles", nargs="?", default="depth-dem.mbtiles")
    parser.add_argument(
        "--encoding", choices=["mapbox", "terrarium"], default="mapbox",
        help="Terrain-RGB encoding (default: mapbox)"
    )
    args = parser.parse_args()

    print(f"Loading {args.input_json} ...")
    with open(args.input_json) as f:
        all_points = json.load(f)

    if not all_points:
        print("No depth points found -- nothing to render.")
        return

    # Bounds and max depth — stored in metadata so go-pmtiles sets correct
    # PMTiles header bounds (required for frontend terrain activation).
    all_lons = [p["lon"] for pts in all_points.values() for p in pts]
    all_lats = [p["lat"] for pts in all_points.values() for p in pts]
    min_lon, max_lon = min(all_lons), max(all_lons)
    min_lat, max_lat = min(all_lats), max(all_lats)
    center_lon = (min_lon + max_lon) / 2
    center_lat = (min_lat + max_lat) / 2
    print(f"Bounds: ({min_lon:.4f}, {min_lat:.4f}) → ({max_lon:.4f}, {max_lat:.4f})")

    zooms = {}
    for key in all_points:
        z, x, y = map(int, key.split("/"))
        zooms.setdefault(z, []).append((x, y))

    print("Pre-gathering neighbor points ...")
    work = []
    for z, tiles in sorted(zooms.items()):
        for tx, ty in tiles:
            lons, lats, deps = gather_points(all_points, z, tx, ty)
            if len(lons) >= MIN_PTS:
                work.append((z, tx, ty, lons, lats, deps, args.encoding))

    print(f"Rendering {len(work)} tiles ({args.encoding}) across {WORKERS} workers ...")

    if os.path.exists(args.output_mbtiles):
        os.remove(args.output_mbtiles)

    db = sqlite3.connect(args.output_mbtiles)
    db.execute("CREATE TABLE metadata (name TEXT, value TEXT)")
    db.execute("CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB)")
    db.execute("CREATE UNIQUE INDEX tile_index ON tiles (zoom_level, tile_column, tile_row)")

    state = os.path.basename(args.output_mbtiles).split("-")[0]
    for name, val in [
        ("name",        f"{state}-depth-dem"),
        ("format",      "png"),
        ("type",        "baselayer"),
        ("description", f"Bathymetric DEM ({args.encoding} terrain-RGB). Water surface=0, depths negative."),
        ("encoding",    args.encoding),
        ("bounds",      f"{min_lon:.6f},{min_lat:.6f},{max_lon:.6f},{max_lat:.6f}"),
        ("center",      f"{center_lon:.6f},{center_lat:.6f}"),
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
    print(f"\nDone -- {total} tiles -> {args.output_mbtiles}")

    out_pmtiles = args.output_mbtiles.replace(".mbtiles", ".pmtiles")
    print(f"\nNext step:")
    print(f"  pmtiles convert {args.output_mbtiles} {out_pmtiles}")
    print(f"\nMapLibre:")
    print(f'  map.addSource("bathymetry", {{')
    print(f'    type: "raster-dem",')
    print(f'    url: "pmtiles://{out_pmtiles}",')
    print(f'    encoding: "{args.encoding}"')
    print(f'  }});')
    print(f'  map.setTerrain({{ source: "bathymetry", exaggeration: 3 }});')


if __name__ == "__main__":
    main()
