import { readFile } from "node:fs/promises";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";

const [localDir, remotePrefix = "terrain"] = process.argv.slice(2);

if (!localDir) {
  console.error("Usage: node scripts/upload-r2-directory.mjs <localDir> [remotePrefix]");
  process.exit(1);
}

const {
  R2_ACCOUNT_ID,
  R2_ACCESS_KEY_ID,
  R2_SECRET_ACCESS_KEY,
  R2_BUCKET,
} = process.env;

if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET) {
  console.error("Missing one or more required R2 env vars: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET.");
  process.exit(1);
}

const client = new S3Client({
  region: "auto",
  endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
  },
});

function listFiles(dir) {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const absolutePath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFiles(absolutePath));
    } else if (entry.isFile()) {
      files.push(absolutePath);
    }
  }

  return files;
}

function contentTypeFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".json") return "application/json";
  if (ext === ".pmtiles") return "application/octet-stream";
  if (ext === ".fgb") return "application/octet-stream";
  return "application/octet-stream";
}

const absoluteLocalDir = path.resolve(localDir);
if (!statSync(absoluteLocalDir).isDirectory()) {
  console.error(`${absoluteLocalDir} is not a directory.`);
  process.exit(1);
}

const files = listFiles(absoluteLocalDir);

for (const filePath of files) {
  const relativePath = path.relative(absoluteLocalDir, filePath).replaceAll("\\", "/");
  const key = `${remotePrefix.replace(/\/+$/g, "")}/${relativePath}`;
  const body = await readFile(filePath);

  await client.send(new PutObjectCommand({
    Bucket: R2_BUCKET,
    Key: key,
    Body: body,
    ContentType: contentTypeFor(filePath),
  }));

  console.log(`uploaded ${key}`);
}
