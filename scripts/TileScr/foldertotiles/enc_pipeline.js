// enc_pipeline.js
// Converts {STATE}_tiles folders (in cwd) into depth + hillshade PMTiles.
// MBTiles files are kept after conversion.
//
// Usage (run from the folder that contains your {STATE}_tiles directories):
//   node enc_pipeline.js --1 --workers=4
//   node enc_pipeline.js --state=FL
//   node enc_pipeline.js --state=FL,PA,TX --workers=3
//
// Groups:
//   --1  PA
//   --2  CT FL GA IA ID
//   --3  IL IN KS KY LA
//   --4  MI MN MO MS MT
//   --5  NC ND NE NH NM
//   --6  NV NY OH OK OR
//   --7  SC SD TX UT VA
//   --8  VT WA WI WV WY
//
// Dependencies (npm install):
//   better-sqlite3, @mapbox/vector-tile, pbf
//
// System dependencies:
//   pmtiles  -- go-pmtiles CLI  https://github.com/protomaps/go-pmtiles/releases
//               Windows: set PMTILES_EXE=C:\path\to\pmtiles.exe
//               Linux/Mac: pmtiles must be on PATH
//   python3  -- with numpy, scipy, Pillow  (pip install numpy scipy Pillow)

const { spawn }      = require("child_process");
const { existsSync } = require("fs");
const { join }       = require("path");
const os             = require("os");

const IS_WIN  = os.platform() === "win32";
const PYTHON  = IS_WIN ? "python" : "python3";
const PMTILES = process.env.PMTILES_EXE
  || (IS_WIN
    ? "C:\\Users\\coler\\Downloads\\go-pmtiles_1.30.3_Windows_x86_64\\pmtiles.exe"
    : "pmtiles");

const GROUPS = {
  1: ["PA"],
  2: ["CT","FL","GA","IA","ID"],
  3: ["IL","IN","KS","KY","LA"],
  4: ["MI","MN","MO","MS","MT"],
  5: ["NC","ND","NE","NH","NM"],
  6: ["NV","NY","OH","OK","OR"],
  7: ["SC","SD","TX","UT","VA"],
  8: ["VT","WA","WI","WV","WY"],
};

// ── parse args ────────────────────────────────────────────────────────────────
const parsed = {};
for (const a of process.argv.slice(2)) {
  const m = a.match(/^--?(\w+)(?:=(.*))?$/);
  if (m) parsed[m[1]] = m[2] !== undefined ? m[2] : true;
}

const workers = parseInt(parsed.workers || parsed.w || "1", 10);

let states;
if (parsed.state) {
  states = parsed.state.toUpperCase().split(",").map(s => s.trim());
} else {
  let group = null;
  for (let g = 1; g <= 8; g++) {
    if (parsed[String(g)]) { group = g; break; }
  }
  if (group === null && parsed.group) group = parseInt(parsed.group, 10);
  if (group === null) {
    console.error("Specify a group: --1 through --8, or --state=XX,YY");
    for (const [g, ss] of Object.entries(GROUPS)) {
      console.error(`  --${g}  ${ss.join(" ")}`);
    }
    process.exit(1);
  }
  states = GROUPS[group];
}

const cwd = process.cwd();
states = states.filter(s => {
  if (existsSync(join(cwd, `${s}_tiles`))) return true;
  console.log(`[${s}] No ${s}_tiles folder -- skipping`);
  return false;
});

if (states.length === 0) {
  console.error("No _tiles folders found in:", cwd);
  process.exit(1);
}

console.log(`\nProcessing ${states.length} state(s) (workers=${workers}): ${states.join(", ")}\n`);

// ── helpers ───────────────────────────────────────────────────────────────────
function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: "inherit" });
    child.on("close", code => code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`)));
    child.on("error", reject);
  });
}

async function processState(state) {
  const tilesDir   = join(cwd, `${state}_tiles`);
  const depthMbt   = join(cwd, `${state}-depth.mbtiles`);
  const depthPmt   = join(cwd, `${state}-depth.pmtiles`);
  const pointsJson = join(cwd, `${state}-depth_points.json`);
  const shadeMbt   = join(cwd, `${state}-hillshade.mbtiles`);
  const shadePmt   = join(cwd, `${state}-hillshade.pmtiles`);
  const demMbt     = join(cwd, `${state}-depth-dem.mbtiles`);
  const demPmt     = join(cwd, `${state}-depth-dem.pmtiles`);

  console.log(`\n====== ${state} ======`);

  await run("node", [join(__dirname, "folder_to_mbtiles.js"), tilesDir, depthMbt]);
  await run(PMTILES, ["convert", depthMbt, depthPmt]);
  console.log(`[${state}] depth.pmtiles done (mbtiles kept)`);

  await run("node", [join(__dirname, "extract_depth_points.js"), tilesDir, pointsJson]);

  await run(PYTHON,  [join(__dirname, "build_hillshade.py"), pointsJson, shadeMbt]);
  if (existsSync(shadeMbt)) {
    await run(PMTILES, ["convert", shadeMbt, shadePmt]);
    console.log(`[${state}] hillshade.pmtiles done (mbtiles kept)`);
  }

  await run(PYTHON, [join(__dirname, "build_dem.py"), pointsJson, demMbt]);
  if (existsSync(demMbt)) {
    await run(PMTILES, ["convert", demMbt, demPmt]);
    console.log(`[${state}] depth-dem.pmtiles done (mbtiles kept)`);
  }

  console.log(`[${state}] Done.`);
}

// ── worker pool ───────────────────────────────────────────────────────────────
async function main() {
  const queue = [...states];
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (queue.length) {
        const state = queue.shift();
        if (!state) break;
        try {
          await processState(state);
        } catch (err) {
          console.error(`[${state}] ERROR: ${err.message}`);
        }
      }
    })
  );
  console.log("\n=== All done ===");
}

main().catch(err => { console.error(err); process.exit(1); });
