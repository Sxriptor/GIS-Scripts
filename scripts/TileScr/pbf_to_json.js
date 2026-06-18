const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { VectorTile } = require("@mapbox/vector-tile");

let Pbf = require("pbf");
Pbf = Pbf.default || Pbf;

const input = process.argv[2];
const output = process.argv[3];
const includeGeometry = process.argv.includes("--geometry");

if (!input) {
  console.log("Usage: node pbf_to_json.js <tile.pbf> [output.json] [--geometry]");
  process.exit(1);
}

let data = fs.readFileSync(input);

if (data[0] === 0x1f && data[1] === 0x8b) {
  data = zlib.gunzipSync(data);
}

const tile = new VectorTile(new Pbf(data));
const result = {
  source: input,
  layers: {},
};

for (const [layerName, layer] of Object.entries(tile.layers)) {
  const features = [];
  const propertyKeys = new Set();
  const typeCounts = {};

  for (let index = 0; index < layer.length; index += 1) {
    const feature = layer.feature(index);
    const geometryType =
      feature.type === 1 ? "Point" : feature.type === 2 ? "LineString" : feature.type === 3 ? "Polygon" : "Unknown";

    Object.keys(feature.properties || {}).forEach((key) => propertyKeys.add(key));
    typeCounts[geometryType] = (typeCounts[geometryType] || 0) + 1;

    const item = {
      id: feature.id,
      type: geometryType,
      properties: feature.properties,
    };

    if (includeGeometry) {
      item.geometry = feature.loadGeometry();
    }

    features.push(item);
  }

  result.layers[layerName] = {
    version: layer.version,
    extent: layer.extent,
    featureCount: layer.length,
    geometryTypes: typeCounts,
    propertyKeys: [...propertyKeys].sort(),
    features,
  };
}

const json = JSON.stringify(result, null, 2);

if (output) {
  fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
  fs.writeFileSync(output, `${json}\n`);
  console.log(`Wrote ${output}`);
} else {
  console.log(json);
}
