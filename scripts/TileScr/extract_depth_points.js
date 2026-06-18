const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { VectorTile } = require("@mapbox/vector-tile");

let Pbf = require("pbf");
Pbf = Pbf.default || Pbf;

const inputDir = process.argv[2] || "decoded_tiles";
const outputFile = process.argv[3] || "depth_points.json";

function tilePixelToLngLat(px, py, z, x, y, extent = 4096) {
  const size = Math.pow(2, z);
  const tx = x + px / extent;
  const ty = y + py / extent;
  const lng = (tx / size) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * ty) / size;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return [lng, lat];
}

const allPoints = {};
let totalPoints = 0;
let tilesProcessed = 0;
let tilesWithBathy = 0;

for (const zStr of fs.readdirSync(inputDir)) {
  const zPath = path.join(inputDir, zStr);
  if (!fs.statSync(zPath).isDirectory()) continue;
  const z = Number(zStr);

  for (const xStr of fs.readdirSync(zPath)) {
    const xPath = path.join(zPath, xStr);
    if (!fs.statSync(xPath).isDirectory()) continue;
    const x = Number(xStr);

    for (const file of fs.readdirSync(xPath)) {
      if (!file.endsWith(".pbf")) continue;
      const y = Number(path.basename(file, ".pbf"));
      const tilePath = path.join(xPath, file);

      let data = fs.readFileSync(tilePath);
      if (data.length === 0) { tilesProcessed++; continue; }
      if (data[0] === 0x1f && data[1] === 0x8b) data = zlib.gunzipSync(data);

      let tile;
      try { tile = new VectorTile(new Pbf(data)); } catch { tilesProcessed++; continue; }

      if (!tile.layers["layer_depcnt"] && !tile.layers["layer_soundg"]) {
        tilesProcessed++;
        continue;
      }

      const key = `${z}/${x}/${y}`;
      const points = [];

      // Contour lines — real0 = depth in meters
      if (tile.layers["layer_depcnt"]) {
        const layer = tile.layers["layer_depcnt"];
        const extent = layer.extent || 4096;
        for (let i = 0; i < layer.length; i++) {
          const feature = layer.feature(i);
          const depth = parseFloat(feature.properties.real0);
          if (isNaN(depth) || depth < 0) continue;
          const geom = feature.loadGeometry();
          for (const ring of geom) {
            // sample ~32 points per line to keep json size reasonable
            const step = Math.max(1, Math.floor(ring.length / 32));
            for (let j = 0; j < ring.length; j += step) {
              const [lon, lat] = tilePixelToLngLat(ring[j].x, ring[j].y, z, x, y, extent);
              points.push({ lon, lat, depth });
            }
          }
        }
      }

      // Soundings — real0 = depth in meters
      if (tile.layers["layer_soundg"]) {
        const layer = tile.layers["layer_soundg"];
        const extent = layer.extent || 4096;
        for (let i = 0; i < layer.length; i++) {
          const feature = layer.feature(i);
          const depth = parseFloat(feature.properties.real0);
          if (isNaN(depth) || depth < 0) continue;
          const geom = feature.loadGeometry();
          for (const ring of geom) {
            for (const pt of ring) {
              const [lon, lat] = tilePixelToLngLat(pt.x, pt.y, z, x, y, extent);
              points.push({ lon, lat, depth });
            }
          }
        }
      }

      // DEPARE polygons — real0=shallow bound, real1=deep bound, use midpoint
      if (tile.layers["layer_areas"]) {
        const layer = tile.layers["layer_areas"];
        const extent = layer.extent || 4096;
        for (let i = 0; i < layer.length; i++) {
          const feature = layer.feature(i);
          if (feature.properties.type !== "DEPARE") continue;
          const d0 = parseFloat(feature.properties.real0);
          const d1 = parseFloat(feature.properties.real1);
          if (isNaN(d0) || isNaN(d1)) continue;
          const depth = (d0 + d1) / 2;
          const geom = feature.loadGeometry();
          const ring = geom[0];
          if (!ring) continue;
          const step = Math.max(1, Math.floor(ring.length / 16));
          for (let j = 0; j < ring.length; j += step) {
            const [lon, lat] = tilePixelToLngLat(ring[j].x, ring[j].y, z, x, y, extent);
            points.push({ lon, lat, depth });
          }
        }
      }

      if (points.length > 0) {
        allPoints[key] = points;
        totalPoints += points.length;
        tilesWithBathy++;
      }
      tilesProcessed++;
    }
  }
}

const out = fs.createWriteStream(outputFile);
out.write("{");
let first = true;
for (const [key, points] of Object.entries(allPoints)) {
  if (!first) out.write(",");
  out.write(JSON.stringify(key) + ":" + JSON.stringify(points));
  first = false;
}
out.write("}");
out.end();
console.log(`Processed ${tilesProcessed} tiles, ${tilesWithBathy} with bathymetry`);
console.log(`Extracted ${totalPoints} depth points -> ${outputFile}`);
