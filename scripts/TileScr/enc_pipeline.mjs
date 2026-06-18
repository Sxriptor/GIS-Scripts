#!/usr/bin/env node
// enc_pipeline.mjs
// Converts {STATE}_tiles (decoded PBF tile directories) into:
//   {STATE}-depth.pmtiles     -- vector depth tiles  (MBTiles kept)
//   {STATE}-hillshade.pmtiles -- raster hillshade    (MBTiles kept)
//
// Usage:
//   node enc_pipeline.mjs --group=1
//   node enc_pipeline.mjs --state=FL
//   node enc_pipeline.mjs --state=FL,PA
//
// Expected: {STATE}_tiles/ next to this script or in cwd (z/x/y.pbf structure)
//
// Dependencies:
//   python3       -- with numpy, scipy, Pillow
//   pmtiles       -- go-pmtiles CLI (set PMTILES_EXE env var or default below)
//   better-sqlite3 -- already in package.json

import { spawn }      from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── config ────────────────────────────────────────────────────────────────────
const IS_WIN  = os.platform() === "win32";
const PYTHON  = IS_WIN ? "python" : "python3";
const PMTILES = process.env.PMTILES_EXE
  ?? (IS_WIN
    ? "C:\\Users\\coler\\Downloads\\go-pmtiles_1.30.3_Windows_x86_64\\pmtiles.exe"
    : "pmtiles");

const GROUPS = {
  1: ["AK","AL","AQ","BS","CA","CT","DE"],
  2: ["FM","GA","GT","HI","HT","ID"],
  3: ["IL","IN","LA","MA","MD","ME","MH"],
  4: ["MI","MN","MS","NC","NH","NJ","NV"],
  5: ["NY","OH","OR","PO","PW","PR"],
  6: ["RI","SC","SP","TX","VA","VT","WA","WI"],
};

// ── parse args ────────────────────────────────────────────────────────────────
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = a.match(/^--?(\w+)(?:=(.*))?$/);
    return m ? [m[1], m[2] ?? true] : [a, true];
  })
);

const proxyNum = parseInt(args.proxy ?? "0", 10);

let states;
if (args.state) {
  states = args.state.toUpperCase().split(",").map((s) => s.trim());
} else if (args.group || args.g) {
  const group = parseInt(args.group ?? args.g, 10);
  states = GROUPS[group];
  if (!states) { console.error(`Invalid group ${group}. Use 1-6.`); process.exit(1); }
} else {
  const searchDir = process.cwd();
  states = readdirSync(searchDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.endsWith("_tiles"))
    .map((e) => e.name.replace(/_tiles$/, ""));
  if (states.length === 0) {
    states = readdirSync(__dirname, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.endsWith("_tiles"))
      .map((e) => e.name.replace(/_tiles$/, ""));
  }
  if (states.length === 0) {
    console.error("No {STATE}_tiles folders found. Pass --group=N or --state=XX.");
    process.exit(1);
  }
  console.log(`Auto-detected: ${states.join(", ")}`);
}

// ── proxy ─────────────────────────────────────────────────────────────────────
if (proxyNum >= 1) {
  const port = 10000 + proxyNum - 1;
  const url  = `http://localhost:${port}`;
  process.env.HTTPS_PROXY = url;
  process.env.HTTP_PROXY  = url;
  console.log(`Proxy ${proxyNum} -> ${url}`);
}

// ── helpers ───────────────────────────────────────────────────────────────────
function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: "inherit", ...opts });
    child.on("close", (code) => {
      if (code !== 0 && !opts.ignoreError) reject(new Error(`${cmd} exited ${code}`));
      else resolve(code);
    });
    child.on("error", reject);
  });
}

function walkPbf(dir) {
  const results = [];
  if (!existsSync(dir)) return results;
  for (const zEntry of readdirSync(dir, { withFileTypes: true })) {
    if (!zEntry.isDirectory()) continue;
    const z = parseInt(zEntry.name, 10);
    if (isNaN(z)) continue;
    const zPath = join(dir, zEntry.name);
    for (const xEntry of readdirSync(zPath, { withFileTypes: true })) {
      if (!xEntry.isDirectory()) continue;
      const x = parseInt(xEntry.name, 10);
      if (isNaN(x)) continue;
      const xPath = join(zPath, xEntry.name);
      for (const f of readdirSync(xPath)) {
        if (!f.endsWith(".pbf")) continue;
        const y = parseInt(f.slice(0, -4), 10);
        if (isNaN(y)) continue;
        results.push({ z, x, y, path: join(xPath, f) });
      }
    }
  }
  return results;
}

function packTilesToMbtiles(tilesDir, outputPath, stateName) {
  if (existsSync(outputPath)) rmSync(outputPath);

  const db = new Database(outputPath);
  db.exec(`
    CREATE TABLE metadata (name TEXT, value TEXT);
    CREATE TABLE tiles (
      zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB
    );
    CREATE UNIQUE INDEX tile_index ON tiles (zoom_level, tile_column, tile_row);
  `);

  const insertMeta = db.prepare("INSERT INTO metadata VALUES (?,?)");
  for (const [name, val] of [
    ["name",   `${stateName}-depth`],
    ["format", "pbf"],
    ["type",   "overlay"],
  ]) insertMeta.run(name, val);

  const insertTile = db.prepare(
    "INSERT OR REPLACE INTO tiles (zoom_level, tile_column, tile_row, tile_data) VALUES (?,?,?,?)"
  );

  const tiles = walkPbf(tilesDir);
  let count = 0;

  const insertBatch = db.transaction((batch) => {
    for (const { z, x, y, path: tilePath } of batch) {
      let data;
      try { data = readFileSync(tilePath); } catch { continue; }
      if (data.length === 0) continue;
      const tmsY = (1 << z) - 1 - y;
      insertTile.run(z, x, tmsY, data);
      count++;
    }
  });

  const BATCH = 1000;
  for (let i = 0; i < tiles.length; i += BATCH) {
    insertBatch(tiles.slice(i, i + BATCH));
    if ((i / BATCH) % 10 === 0 && i > 0) {
      process.stdout.write(`\r  ${i}/${tiles.length} tiles packed...`);
    }
  }
  if (tiles.length > 0) process.stdout.write(`\r  ${count}/${tiles.length} tiles packed.    \n`);

  db.close();
  return count;
}

// ── per-state pipeline ────────────────────────────────────────────────────────
async function processState(state) {
  const searchDir = process.cwd();
  const tilesDir = existsSync(join(searchDir, `${state}_tiles`))
    ? join(searchDir, `${state}_tiles`)
    : existsSync(join(__dirname, `${state}_tiles`))
      ? join(__dirname, `${state}_tiles`)
      : null;

  if (!tilesDir) {
    console.log(`[${state}] No ${state}_tiles folder found -- skipping`);
    return;
  }

  console.log(`\n====== ${state} ======`);
  console.log(`[${state}] Tiles: ${tilesDir}`);

  const cwd              = process.cwd();
  const depthMbtiles     = join(cwd, `${state}-depth.mbtiles`);
  const depthPmtiles     = join(cwd, `${state}-depth.pmtiles`);
  const depthPointsJson  = join(cwd, `${state}-depth_points.json`);
  const hillshadeMbtiles = join(cwd, `${state}-hillshade.mbtiles`);
  const hillshadePmtiles = join(cwd, `${state}-hillshade.pmtiles`);

  // ── 1. Pack PBF tiles → depth MBTiles ─────────────────────────────────────
  console.log(`[${state}] Packing tiles → MBTiles...`);
  const tileCount = packTilesToMbtiles(tilesDir, depthMbtiles, state);
  if (tileCount === 0) {
    console.log(`[${state}] No tiles found -- skipping.`);
    return;
  }
  console.log(`[${state}] Depth MBTiles ready: ${depthMbtiles}`);

  // ── 2. Depth MBTiles → PMTiles  (MBTiles kept) ────────────────────────────
  console.log(`[${state}] Converting depth → PMTiles...`);
  await run(PMTILES, ["convert", depthMbtiles, depthPmtiles]);
  console.log(`[${state}] Depth PMTiles: ${depthPmtiles}  (MBTiles kept)`);

  // ── 3. Extract depth points from tiles ────────────────────────────────────
  console.log(`[${state}] Extracting depth points...`);
  await run("node", [join(__dirname, "extract_depth_points.js"), tilesDir, depthPointsJson]);

  // ── 4. Build hillshade raster MBTiles ─────────────────────────────────────
  console.log(`[${state}] Building hillshade...`);
  await run(PYTHON, [join(__dirname, "build_hillshade.py"), depthPointsJson, hillshadeMbtiles],
    { ignoreError: true });

  // ── 5. Hillshade MBTiles → PMTiles  (MBTiles kept) ────────────────────────
  if (existsSync(hillshadeMbtiles)) {
    console.log(`[${state}] Converting hillshade → PMTiles...`);
    await run(PMTILES, ["convert", hillshadeMbtiles, hillshadePmtiles]);
    console.log(`[${state}] Hillshade PMTiles: ${hillshadePmtiles}  (MBTiles kept)`);
  } else {
    console.log(`[${state}] No hillshade output (no bathymetry depth points found).`);
  }

  console.log(`[${state}] Done.`);
}

// ── main ──────────────────────────────────────────────────────────────────────
console.log(`\n=== Processing: ${states.join(", ")} ===\n`);
for (const state of states) {
  await processState(state);
}
console.log(`\n=== Done ===`);
