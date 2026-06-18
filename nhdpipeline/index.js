#!/usr/bin/env node

/**
 * NHD Pipeline: Extract and process NHD GeoPackage files
 * Outputs JSON for waterbodies, flowlines, and pre-computed connections
 * Cross-platform (Mac, Windows, Linux) — requires Node.js and better-sqlite3
 *
 * Usage:
 *   node nhdpipeline/index.js
 *
 * Expects: NHD_H_*_State_GPKG.gpkg files in the current directory or subdirectories
 * Outputs: JSON files in nhdpipeline/output/
 */

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const OUTPUT_DIR = path.join(__dirname, 'output');

// ─────────────────────────────────────────────────────────────────────────────
// Utility: State abbreviation mapping
// ─────────────────────────────────────────────────────────────────────────────

const STATE_ABBREV = {
  'Pennsylvania': 'pa',
  'New York': 'ny',
  'Massachusetts': 'ma',
  'Connecticut': 'ct',
  'New Jersey': 'nj',
  'Vermont': 'vt',
  'New Hampshire': 'nh',
  'Rhode Island': 'ri',
  'Maryland': 'md',
  'Delaware': 'de',
  'Virginia': 'va',
  'West Virginia': 'wv',
  'North Carolina': 'nc',
  'South Carolina': 'sc',
  'Georgia': 'ga',
  'Florida': 'fl',
  'Alabama': 'al',
  'Mississippi': 'ms',
  'Louisiana': 'la',
  'Texas': 'tx',
  'Arkansas': 'ar',
  'Tennessee': 'tn',
  'Kentucky': 'ky',
  'Ohio': 'oh',
  'Indiana': 'in',
  'Illinois': 'il',
  'Michigan': 'mi',
  'Wisconsin': 'wi',
  'Minnesota': 'mn',
  'Iowa': 'ia',
  'Missouri': 'mo',
  'Kansas': 'ks',
  'Nebraska': 'ne',
  'South Dakota': 'sd',
  'North Dakota': 'nd',
  'Montana': 'mt',
  'Wyoming': 'wy',
  'Colorado': 'co',
  'New Mexico': 'nm',
  'Arizona': 'az',
  'Utah': 'ut',
  'Nevada': 'nv',
  'Idaho': 'id',
  'Washington': 'wa',
  'Oregon': 'or',
  'California': 'ca',
  'Alaska': 'ak',
  'Hawaii': 'hi',
};

// ─────────────────────────────────────────────────────────────────────────────
// Find all GPKG files
// ─────────────────────────────────────────────────────────────────────────────

function findGpkgFiles(dir) {
  const gpkgFiles = [];

  function walk(currentPath) {
    try {
      const files = fs.readdirSync(currentPath);
      for (const file of files) {
        const fullPath = path.join(currentPath, file);
        const stat = fs.statSync(fullPath);

        if (stat.isDirectory()) {
          walk(fullPath);
        } else if (file.endsWith('.gpkg') && file.includes('NHD_H_')) {
          gpkgFiles.push(fullPath);
        }
      }
    } catch (e) {
      // skip on permission errors
    }
  }

  walk(dir);
  return gpkgFiles;
}

// ─────────────────────────────────────────────────────────────────────────────
// Extract state name from GPKG path
// ─────────────────────────────────────────────────────────────────────────────

function extractStateName(gpkgPath) {
  // NHD_H_Pennsylvania_State_GPKG.gpkg → "Pennsylvania" → "pa"
  const match = gpkgPath.match(/NHD_H_([A-Za-z_]+)_State_GPKG/);
  if (!match) return null;

  const stateName = match[1].replace(/_/g, ' ');
  return STATE_ABBREV[stateName] || stateName.toLowerCase();
}

// ─────────────────────────────────────────────────────────────────────────────
// Export flowlines and waterbodies
// ─────────────────────────────────────────────────────────────────────────────

function exportFlowlines(db, stateAbbrev) {
  console.log(`  Exporting flowlines...`);

  const stmt = db.prepare(`
    SELECT
      f.permanent_identifier,
      f.gnis_id,
      f.gnis_name,
      f.lengthkm,
      f.reachcode,
      f.ftype,
      f.fcode,
      f.flowdir,
      f.mainpath,
      f.innetwork,
      f.wbarea_permanent_identifier,
      v.streamlevel,
      v.streamorder,
      v.fromnode,
      v.tonode,
      v.hydroseq,
      v.levelpathid,
      v.terminalpathid,
      v.uphydroseq,
      v.dnminhydroseq,
      v.divergenceflag,
      v.startflag,
      v.terminalflag
    FROM NHDFlowline f
    LEFT JOIN NHDFlowlineVAA v ON f.permanent_identifier = v.permanent_identifier
  `);

  const flowlines = stmt.all();
  const outputPath = path.join(OUTPUT_DIR, `${stateAbbrev}_flowline.json`);
  fs.writeFileSync(outputPath, JSON.stringify(flowlines, null, 2));

  console.log(`    Wrote ${flowlines.length} flowlines to ${path.basename(outputPath)}`);
  return flowlines;
}

function exportWaterbodies(db, stateAbbrev) {
  console.log(`  Exporting waterbodies...`);

  const stmt = db.prepare(`
    SELECT
      permanent_identifier,
      gnis_id,
      gnis_name,
      areasqkm,
      reachcode,
      ftype,
      fcode
    FROM NHDWaterbody
  `);

  const waterbodies = stmt.all();
  const outputPath = path.join(OUTPUT_DIR, `${stateAbbrev}_waterbody.json`);
  fs.writeFileSync(outputPath, JSON.stringify(waterbodies, null, 2));

  console.log(`    Wrote ${waterbodies.length} waterbodies to ${path.basename(outputPath)}`);
  return waterbodies;
}

// ─────────────────────────────────────────────────────────────────────────────
// Compute inflows/outflows for waterbodies
// ─────────────────────────────────────────────────────────────────────────────

function computeWaterbodyConnections(db) {
  console.log(`  Computing waterbody connections...`);

  // Get all waterbodies
  const waterbodyStmt = db.prepare(`SELECT permanent_identifier FROM NHDWaterbody`);
  const waterbodies = waterbodyStmt.all();

  // For each waterbody, compute inflows/outflows
  const connectStmt = db.prepare(`
    WITH through_lines AS (
      SELECT fromnode, tonode
      FROM NHDFlowline
      WHERE wbarea_permanent_identifier = ?
        AND innetwork = 1
    ),
    inflows AS (
      SELECT DISTINCT
        f.permanent_identifier,
        f.gnis_name,
        f.streamorder,
        f.lengthkm,
        'inflow' AS connection_type
      FROM through_lines t
      JOIN NHDFlowline f ON f.tonode = t.fromnode
      WHERE f.wbarea_permanent_identifier IS NOT ?
        AND f.innetwork = 1
    ),
    outflows AS (
      SELECT DISTINCT
        f.permanent_identifier,
        f.gnis_name,
        f.streamorder,
        f.lengthkm,
        'outflow' AS connection_type
      FROM through_lines t
      JOIN NHDFlowline f ON f.fromnode = t.tonode
      WHERE f.wbarea_permanent_identifier IS NOT ?
        AND f.innetwork = 1
    )
    SELECT * FROM inflows
    UNION ALL
    SELECT * FROM outflows
  `);

  const connections = {};
  for (const wb of waterbodies) {
    const id = wb.permanent_identifier;
    const conns = connectStmt.all(id, id, id);
    if (conns.length > 0) {
      connections[id] = conns;
    }
  }

  return connections;
}

// ─────────────────────────────────────────────────────────────────────────────
// Compute upstream/downstream for flowlines
// ─────────────────────────────────────────────────────────────────────────────

function computeFlowlineConnections(db) {
  console.log(`  Computing flowline connections (upstream/downstream)...`);

  // Get all named flowlines
  const flowlineStmt = db.prepare(`
    SELECT permanent_identifier FROM NHDFlowline WHERE gnis_name IS NOT NULL
  `);
  const flowlines = flowlineStmt.all();

  const upstreamStmt = db.prepare(`
    WITH RECURSIVE up AS (
      SELECT
        f.permanent_identifier,
        f.fromnode,
        0 AS depth
      FROM NHDFlowline f
      WHERE f.permanent_identifier = ?
        AND f.innetwork = 1

      UNION ALL

      SELECT
        f.permanent_identifier,
        f.fromnode,
        u.depth + 1
      FROM NHDFlowline f
      JOIN up u ON f.tonode = u.fromnode
      WHERE u.depth < 150
        AND f.innetwork = 1
    )
    SELECT permanent_identifier FROM up WHERE permanent_identifier != ?
  `);

  const downstreamStmt = db.prepare(`
    WITH RECURSIVE down AS (
      SELECT
        f.permanent_identifier,
        f.tonode,
        0 AS depth
      FROM NHDFlowline f
      WHERE f.permanent_identifier = ?
        AND f.innetwork = 1

      UNION ALL

      SELECT
        f.permanent_identifier,
        f.tonode,
        d.depth + 1
      FROM NHDFlowline f
      JOIN down d ON f.fromnode = d.tonode
      WHERE d.depth < 150
        AND f.innetwork = 1
    )
    SELECT permanent_identifier FROM down WHERE permanent_identifier != ?
  `);

  const connections = {};
  for (const fl of flowlines) {
    const id = fl.permanent_identifier;
    const upstream = upstreamStmt.all(id, id);
    const downstream = downstreamStmt.all(id, id);

    if (upstream.length > 0 || downstream.length > 0) {
      connections[id] = {
        upstream: upstream.map(u => u.permanent_identifier),
        downstream: downstream.map(d => d.permanent_identifier),
      };
    }
  }

  return connections;
}

// ─────────────────────────────────────────────────────────────────────────────
// Main process for a single state
// ─────────────────────────────────────────────────────────────────────────────

function processState(gpkgPath) {
  const stateAbbrev = extractStateName(gpkgPath);
  if (!stateAbbrev) {
    console.warn(`⚠ Could not extract state name from ${gpkgPath}`);
    return;
  }

  console.log(`\n📍 Processing ${stateAbbrev.toUpperCase()} (${gpkgPath})`);

  try {
    const db = new Database(gpkgPath, { readonly: true });

    // Export data
    const flowlines = exportFlowlines(db, stateAbbrev);
    const waterbodies = exportWaterbodies(db, stateAbbrev);

    // Compute connections
    const wbConnections = computeWaterbodyConnections(db);
    const flConnections = computeFlowlineConnections(db);

    // Save connections
    const wbConnPath = path.join(OUTPUT_DIR, `${stateAbbrev}_waterbody_connections.json`);
    fs.writeFileSync(wbConnPath, JSON.stringify(wbConnections, null, 2));
    console.log(`    Wrote ${Object.keys(wbConnections).length} waterbody connections`);

    const flConnPath = path.join(OUTPUT_DIR, `${stateAbbrev}_flowline_connections.json`);
    fs.writeFileSync(flConnPath, JSON.stringify(flConnections, null, 2));
    console.log(`    Wrote ${Object.keys(flConnections).length} flowline connections`);

    db.close();
    console.log(`✅ ${stateAbbrev.toUpperCase()} complete`);

  } catch (error) {
    console.error(`❌ Error processing ${stateAbbrev}:`, error.message);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────────────────────────────────────

function main() {
  // Create output directory
  if (!fs.existsSync(OUTPUT_DIR)) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  }

  console.log('\n🌊 NHD Pipeline: Extract and Process\n');

  // Find all GPKG files
  const gpkgFiles = findGpkgFiles(process.cwd());

  if (gpkgFiles.length === 0) {
    console.error('❌ No NHD_H_*_State_GPKG.gpkg files found in current directory');
    process.exit(1);
  }

  console.log(`Found ${gpkgFiles.length} GPKG file(s):\n${gpkgFiles.map(f => `  - ${f}`).join('\n')}\n`);

  // Process each state
  for (const gpkgPath of gpkgFiles) {
    processState(gpkgPath);
  }

  console.log(`\n✨ All done! Output saved to: ${OUTPUT_DIR}\n`);
}

if (require.main === module) {
  main();
}

module.exports = { processState };
