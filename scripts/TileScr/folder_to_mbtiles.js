// folder_to_mbtiles.js
// Packs a z/x/y.pbf tile directory into an MBTiles (vector tiles, pbf format).
//
// Usage:
//   node folder_to_mbtiles.js <tiles_dir> <output.mbtiles>

const fs      = require("fs");
const path    = require("path");
const Database = require("better-sqlite3");

const tilesDir   = process.argv[2];
const outputPath = process.argv[3];

if (!tilesDir || !outputPath) {
  console.error("Usage: node folder_to_mbtiles.js <tiles_dir> <output.mbtiles>");
  process.exit(1);
}

if (!fs.existsSync(tilesDir)) {
  console.error(`Tiles dir not found: ${tilesDir}`);
  process.exit(1);
}

const stateName = path.basename(outputPath).replace(/-depth\.mbtiles$/i, "");

function walkPbf(dir) {
  const results = [];
  for (const zEntry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!zEntry.isDirectory()) continue;
    const z = parseInt(zEntry.name, 10);
    if (isNaN(z)) continue;
    const zPath = path.join(dir, zEntry.name);
    for (const xEntry of fs.readdirSync(zPath, { withFileTypes: true })) {
      if (!xEntry.isDirectory()) continue;
      const x = parseInt(xEntry.name, 10);
      if (isNaN(x)) continue;
      const xPath = path.join(zPath, xEntry.name);
      for (const f of fs.readdirSync(xPath)) {
        if (!f.endsWith(".pbf")) continue;
        const y = parseInt(f.slice(0, -4), 10);
        if (isNaN(y)) continue;
        results.push({ z, x, y, filePath: path.join(xPath, f) });
      }
    }
  }
  return results;
}

if (fs.existsSync(outputPath)) fs.rmSync(outputPath);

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

console.log(`Scanning ${tilesDir}...`);
const tiles = walkPbf(tilesDir);
console.log(`Found ${tiles.length} tiles. Writing ${outputPath}...`);

let count = 0;
const BATCH = 1000;

const insertBatch = db.transaction((batch) => {
  for (const { z, x, y, filePath } of batch) {
    let data;
    try { data = fs.readFileSync(filePath); } catch { continue; }
    if (data.length === 0) continue;
    const tmsY = (1 << z) - 1 - y;
    insertTile.run(z, x, tmsY, data);
    count++;
  }
});

for (let i = 0; i < tiles.length; i += BATCH) {
  insertBatch(tiles.slice(i, i + BATCH));
  if (i > 0 && (i / BATCH) % 10 === 0) {
    process.stdout.write(`\r  ${count}/${tiles.length} tiles...`);
  }
}

db.close();
console.log(`\r  ${count} tiles packed -> ${outputPath}`);
