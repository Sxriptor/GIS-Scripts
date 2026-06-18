import fs from "fs";
import zlib from "zlib";
import { VectorTile } from "@mapbox/vector-tile";
import { Pbf } from "pbf";

const file = process.argv[2];

let data = fs.readFileSync(file);

console.log(
  "First bytes:",
  [...data.slice(0, 16)].map(b => b.toString(16).padStart(2, "0")).join(" ")
);

if (data[0] === 0x1f && data[1] === 0x8b) {
  console.log("Detected gzip. Decompressing...");
  data = zlib.gunzipSync(data);
}

try {
  const tile = new VectorTile(new Pbf(data));
  console.log("Layers:", Object.keys(tile.layers));
} catch (err) {
  console.error("Failed to parse as Mapbox Vector Tile:");
  console.error(err.message);
}