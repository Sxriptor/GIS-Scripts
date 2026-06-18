// enc_to_depth_points.js
// Converts a SOUNDG GeoJSON (extracted via ogr2ogr from S-57 ENCs) into
// the depth_points.json format consumed by build_hillshade.py.
//
// S-57 SOUNDG features are MultiPoint Z where the Z coordinate = depth in meters.
//
// Usage:
//   node enc_to_depth_points.js soundg.geojson depth_points.json [zoom]

const fs = require("fs");

const inputFile  = process.argv[2] || "soundg.geojson";
const outputFile = process.argv[3] || "depth_points.json";
const ZOOM       = parseInt(process.argv[4] || "14", 10);

function lngLatToTile(lng, lat, z) {
  const n      = Math.pow(2, z);
  const x      = Math.floor(((lng + 180) / 360) * n);
  const latRad = (lat * Math.PI) / 180;
  const y      = Math.floor(
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n
  );
  return {
    x: Math.max(0, Math.min(n - 1, x)),
    y: Math.max(0, Math.min(n - 1, y)),
  };
}

const raw = fs.readFileSync(inputFile, "utf8");
const geojson = JSON.parse(raw);

const result = {};
let totalPoints = 0;

for (const feature of geojson.features || []) {
  const geom = feature.geometry;
  if (!geom) continue;

  let coords = [];
  if (geom.type === "MultiPoint") {
    coords = geom.coordinates;
  } else if (geom.type === "Point") {
    coords = [geom.coordinates];
  }

  for (const coord of coords) {
    const [lng, lat, depth] = coord;
    if (depth == null || isNaN(depth) || depth < 0) continue;

    const { x, y } = lngLatToTile(lng, lat, ZOOM);
    const key = `${ZOOM}/${x}/${y}`;
    if (!result[key]) result[key] = [];
    result[key].push({ lon: lng, lat, depth });
    totalPoints++;
  }
}

fs.writeFileSync(outputFile, JSON.stringify(result));
console.log(
  `Grouped ${totalPoints} soundings into ${Object.keys(result).length} tiles (z${ZOOM}) -> ${outputFile}`
);
