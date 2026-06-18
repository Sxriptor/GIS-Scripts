const { PMTiles, FetchSource } = require("pmtiles");
const path = require("path");

// PMTiles needs a URL-based source, use file://
const filePath = process.argv[2];
if (!filePath) {
  console.log("Usage: node check_pmtiles_zoom.js <file.pmtiles>");
  process.exit(1);
}

const absPath = path.resolve(filePath);
const url = `file:///${absPath.replace(/\\/g, "/")}`;

async function main() {
  const p = new PMTiles(url);
  const header = await p.getHeader();
  console.log(`Min Zoom: ${header.minZoom}`);
  console.log(`Max Zoom: ${header.maxZoom}`);
  console.log(`Bounds: ${header.minLon}, ${header.minLat}, ${header.maxLon}, ${header.maxLat}`);
  console.log(`Tile Type: ${header.tileType}`);

  const metadata = await p.getMetadata();
  console.log("\nMetadata:", JSON.stringify(metadata, null, 2));
}

main().catch(console.error);
