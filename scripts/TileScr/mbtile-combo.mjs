#!/usr/bin/env node
// mbtile-combo.mjs
// Merges multiple MBTiles files and converts the result to PMTiles.
//
// Usage:
//   node mbtile-combo.mjs --out=PA-depth.pmtiles PA-navigation.mbtiles PA-inland.mbtiles
//   node mbtile-combo.mjs --out=FL-depth.pmtiles FL-navigation.mbtiles FL-inland.mbtiles

import { spawn }      from "node:child_process";
import { existsSync, unlinkSync } from "node:fs";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";

const IS_WIN  = os.platform() === "win32";
const PMTILES = process.env.PMTILES_EXE
  ?? (IS_WIN
    ? "C:\\Users\\coler\\Downloads\\go-pmtiles_1.30.3_Windows_x86_64\\pmtiles.exe"
    : "pmtiles");

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: "inherit" });
    child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`)));
    child.on("error", reject);
  });
}

function toWslPath(p) {
  return new Promise((resolve, reject) => {
    const child = spawn("wsl", ["wslpath", p.replace(/\\/g, "/")]);
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", () => resolve(out.trim()));
    child.on("error", reject);
  });
}

// parse args
const inputs = [];
let outFile  = null;

for (const arg of process.argv.slice(2)) {
  if (arg.startsWith("--out=")) outFile = arg.slice(6);
  else inputs.push(arg);
}

if (inputs.length < 2) {
  console.error("Usage: node mbtile-combo.mjs --out=output.pmtiles file1.mbtiles file2.mbtiles ...");
  process.exit(1);
}

// default output name from first input
if (!outFile) {
  outFile = basename(inputs[0]).replace(/\.mbtiles$/i, "") + "-combined.pmtiles";
}

const mergedMbtiles = outFile.replace(/\.pmtiles$/i, ".mbtiles");

// check all inputs exist
for (const f of inputs) {
  if (!existsSync(f)) { console.error(`File not found: ${f}`); process.exit(1); }
}

console.log(`Merging ${inputs.length} files -> ${mergedMbtiles}`);

if (IS_WIN) {
  const wslInputs = await Promise.all(inputs.map(toWslPath));
  const wslOut    = await toWslPath(mergedMbtiles);
  await run("wsl", ["tile-join", "-o", wslOut, "--force", ...wslInputs]);
} else {
  await run("tile-join", ["-o", mergedMbtiles, "--force", ...inputs]);
}

console.log(`Converting -> ${outFile}`);
await run(PMTILES, ["convert", mergedMbtiles, outFile]);
try { unlinkSync(mergedMbtiles); } catch {}

console.log(`Done: ${outFile}`);
