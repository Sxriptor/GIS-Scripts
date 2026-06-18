// import-nhd-pa.mjs
// Reads the NHD CSV files and inserts into Supabase via the REST API.
// No direct PostgreSQL connection needed — uses HTTPS like the app does.
//
// Usage:
//   node scripts/import-nhd-pa.mjs
//
// Prerequisites:
//   - Run the PowerShell script first to generate the CSVs:
//       .\scripts\import-nhd-pa.ps1 -DbPassword "x" -SkipLoad
//     (or just let the PS script generate the CSVs and stop before the psql step)
//   - Migration 020_nhd_pennsylvania.sql applied in Supabase SQL editor
//   - SUPABASE_SERVICE_ROLE_KEY set in .env.local

import { createClient } from "@supabase/supabase-js";
import { createReadStream } from "fs";
import { createInterface } from "readline";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { readFileSync } from "fs";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Load env from .env.local
function loadEnv() {
  const envPath = resolve(__dirname, "../.env.local");
  try {
    const lines = readFileSync(envPath, "utf8").split("\n");
    for (const line of lines) {
      const [key, ...rest] = line.split("=");
      if (key && rest.length) process.env[key.trim()] = rest.join("=").trim();
    }
  } catch {
    // fall through to process.env
  }
}

loadEnv();

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SERVICE_KEY  = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SERVICE_KEY) {
  console.error("Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env.local");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const BATCH_SIZE = 2000;

// Parse a CSV file into an array of objects, applying a transform to each row
async function* readCsv(filePath, transform) {
  const rl = createInterface({
    input: createReadStream(filePath),
    crlfDelay: Infinity,
  });

  let headers = null;
  for await (const line of rl) {
    if (!line.trim()) continue;
    if (!headers) {
      // Lowercase all headers — ogr2ogr preserves original GeoPackage casing
      // (e.g. "FromNode", "WBArea_Permanent_Identifier") but our transform
      // functions use lowercase keys, so they'd silently read undefined without this.
      headers = line.split(",").map((h) => h.trim().replace(/^"|"$/g, "").toLowerCase());
      continue;
    }
    const values = line.split(",");
    const row = {};
    for (let i = 0; i < headers.length; i++) {
      const val = (values[i] ?? "").trim().replace(/^"|"$/g, "");
      row[headers[i]] = val === "" ? null : val;
    }
    yield transform ? transform(row) : row;
  }
}

function toNum(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function toInt(v) {
  if (v == null || v === "") return null;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

function transformFlowline(row) {
  return {
    permanent_identifier:        row.permanent_identifier,
    gnis_id:                     row.gnis_id,
    gnis_name:                   row.gnis_name,
    lengthkm:                    toNum(row.lengthkm),
    reachcode:                   row.reachcode,
    ftype:                       toInt(row.ftype),
    fcode:                       toInt(row.fcode),
    flowdir:                     toInt(row.flowdir),
    mainpath:                    toInt(row.mainpath),
    innetwork:                   toInt(row.innetwork),
    wbarea_permanent_identifier: row.wbarea_permanent_identifier,
    streamlevel:                 toInt(row.streamlevel),
    streamorder:                 toInt(row.streamorder),
    fromnode:                    toNum(row.fromnode),
    tonode:                      toNum(row.tonode),
    hydroseq:                    toNum(row.hydroseq),
    levelpathid:                 toNum(row.levelpathid),
    terminalpathid:              toNum(row.terminalpathid),
    uphydroseq:                  toNum(row.uphydroseq),
    dnminhydroseq:               toNum(row.dnminhydroseq),
    divergenceflag:              toInt(row.divergenceflag),
    startflag:                   toInt(row.startflag),
    terminalflag:                toInt(row.terminalflag),
  };
}

function transformWaterbody(row) {
  return {
    permanent_identifier: row.permanent_identifier,
    gnis_id:              row.gnis_id,
    gnis_name:            row.gnis_name,
    areasqkm:             toNum(row.areasqkm),
    reachcode:            row.reachcode,
    ftype:                toInt(row.ftype),
    fcode:                toInt(row.fcode),
  };
}

async function importTable(csvPath, tableName, transform) {
  console.log(`\nImporting ${tableName} from ${csvPath}...`);

  let batch = [];
  let total = 0;
  let batchNum = 0;

  async function flush() {
    if (!batch.length) return;
    batchNum++;
    const { error } = await supabase.from(tableName).insert(batch);
    if (error) {
      console.error(`  Batch ${batchNum} error:`, error.message);
      process.exit(1);
    }
    total += batch.length;
    process.stdout.write(`\r  Inserted ${total.toLocaleString()} rows...`);
    batch = [];
  }

  for await (const row of readCsv(csvPath, transform)) {
    batch.push(row);
    if (batch.length >= BATCH_SIZE) await flush();
  }
  await flush();

  console.log(`\n  Done — ${total.toLocaleString()} rows inserted.`);
}

// ── Find CSV files ────────────────────────────────────────────────────────────

const csvDir = resolve(__dirname, "../nhd_csv");

// ogr2ogr -f CSV outputs into a subdirectory named after the layer
function findCsv(dir, name) {
  const candidates = [
    resolve(dir, name, `${name}.csv`),
    resolve(dir, `${name}.csv`),
  ];
  for (const p of candidates) {
    try { readFileSync(p, { encoding: "utf8", flag: "r" }); return p; } catch {}
  }
  return null;
}

const flowlineCsv  = findCsv(csvDir, "nhd_flowline");
const waterbodyCsv = findCsv(csvDir, "nhd_waterbody");

if (!flowlineCsv || !waterbodyCsv) {
  console.error(
    `CSV files not found in ${csvDir}.\n` +
    `Run the ogr2ogr export steps from import-nhd-pa.ps1 first.`
  );
  process.exit(1);
}

// ── Run ───────────────────────────────────────────────────────────────────────

console.log("=== Watrways NHD Pennsylvania Import (via Supabase REST) ===");
console.log(`URL: ${SUPABASE_URL}`);

await importTable(flowlineCsv,  "nhd_flowline",  transformFlowline);
await importTable(waterbodyCsv, "nhd_waterbody", transformWaterbody);

console.log("\n=== Import complete ===");
