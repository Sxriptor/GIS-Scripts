// import-cameras.mjs
// Reads the YouTube webcams CSV and imports them with spiderweb layout.
//
// Usage:
//   node scripts/import-cameras.mjs
//
// Prerequisites:
//   - SUPABASE_SERVICE_ROLE_KEY set in .env.local
//   - Migration 023_live_cameras.sql applied in Supabase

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
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SERVICE_KEY) {
  console.error("Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env.local");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

// Center point for all cameras
const CENTER_LAT = 39.58983;
const CENTER_LNG = -72.77631;

// Spiderweb layout: distribute cameras in concentric rings
function generateSpiderweb(count) {
  const coordinates = [];

  // Ring configuration: [ringIndex, distanceInDegrees, camerasInRing]
  // Start with center, then expand outward
  const rings = [];
  let camerasPlaced = 0;
  let ringIndex = 0;

  // Place first camera at center
  coordinates.push({
    lat: CENTER_LAT,
    lng: CENTER_LNG,
  });
  camerasPlaced = 1;

  // Generate concentric rings
  while (camerasPlaced < count) {
    ringIndex++;
    const distanceFromCenter = 0.08 * ringIndex; // ~8.8 km per ring at 39° latitude
    const camerasInThisRing = Math.min(
      Math.ceil(4 * ringIndex), // Increase cameras per ring
      count - camerasPlaced
    );

    for (let i = 0; i < camerasInThisRing; i++) {
      const angle = (i / camerasInThisRing) * 2 * Math.PI;
      const lat = CENTER_LAT + distanceFromCenter * Math.sin(angle);
      const lng = CENTER_LNG + distanceFromCenter * Math.cos(angle) / Math.cos((CENTER_LAT * Math.PI) / 180);

      coordinates.push({ lat, lng });
      camerasPlaced++;

      if (camerasPlaced >= count) break;
    }
  }

  return coordinates.slice(0, count);
}

async function readCsv(filePath) {
  const cameras = [];
  const rl = createInterface({
    input: createReadStream(filePath),
    crlfDelay: Infinity,
  });

  let headers = null;
  for await (const line of rl) {
    if (!line.trim()) continue;
    if (!headers) {
      headers = line.split(",").map((h) => h.trim().replace(/^"|"$/g, ""));
      continue;
    }

    const values = line.split(",").map((v) => v.trim().replace(/^"|"$/g, ""));
    const row = {};
    for (let i = 0; i < headers.length; i++) {
      row[headers[i]] = values[i] ?? "";
    }

    cameras.push(row);
  }

  return cameras;
}

function toEmbedUrl(url) {
  if (!url) return url;

  // YouTube: https://www.youtube.com/watch?v=VIDEO_ID -> https://www.youtube.com/embed/VIDEO_ID
  const youtubeMatch = url.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
  if (youtubeMatch) {
    return `https://www.youtube.com/embed/${youtubeMatch[1]}`;
  }

  return url;
}

async function importCameras() {
  console.log("=== Watrways Live Cameras Import ===");

  // Read CSV
  const csvPath = resolve(__dirname, "watrways_youtube_webcams.csv");
  const csvData = await readCsv(csvPath);
  console.log(`\nLoaded ${csvData.length} cameras from CSV`);

  // Generate spiderweb coordinates
  const coordinates = generateSpiderweb(csvData.length);
  console.log(`Generated spiderweb layout with ${coordinates.length} positions`);

  // Get admin user ID from database (assumes first admin)
  const { data: adminUsers, error: adminError } = await supabase
    .from("profiles")
    .select("id")
    .eq("is_admin", true)
    .limit(1);

  if (adminError || !adminUsers?.length) {
    console.error("Could not find admin user:", adminError?.message || "no admins found");
    process.exit(1);
  }

  const adminId = adminUsers[0].id;
  console.log(`Using admin user: ${adminId}`);

  // Prepare camera records
  const cameras = csvData.map((row, idx) => ({
    user_id: adminId,
    name: row.video_name || `Webcam ${idx + 1}`,
    stream_url: toEmbedUrl(row.video_url),
    lat: coordinates[idx].lat,
    lng: coordinates[idx].lng,
    direction: 0,
    description: row.resolved_address || row.location_guess || null,
    is_active: true,
  }));

  // Insert in batches
  const BATCH_SIZE = 50;
  let inserted = 0;

  for (let i = 0; i < cameras.length; i += BATCH_SIZE) {
    const batch = cameras.slice(i, i + BATCH_SIZE);
    const { error } = await supabase.from("live_cameras").insert(batch);

    if (error) {
      console.error(`Batch ${Math.floor(i / BATCH_SIZE) + 1} error:`, error.message);
      process.exit(1);
    }

    inserted += batch.length;
    process.stdout.write(`\rInserted ${inserted}/${cameras.length} cameras...`);
  }

  console.log(`\n\n=== Import complete ===`);
  console.log(`Center location: ${CENTER_LAT}, ${CENTER_LNG}`);
  console.log(`Total cameras imported: ${inserted}`);
}

await importCameras();
