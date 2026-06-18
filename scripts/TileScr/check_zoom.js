const fs = require("fs");

const file = process.argv[2];
const buf = fs.readFileSync(file);
const dv = new DataView(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));

const minZoom = dv.getUint8(100);
const maxZoom = dv.getUint8(101);

console.log(`Min Zoom: ${minZoom}`);
console.log(`Max Zoom: ${maxZoom}`);
