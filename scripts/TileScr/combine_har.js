const fs = require("fs");
const path = require("path");

const HAR_DIR = path.join(process.cwd(), "harfiles");
const OUTPUT_DIR = path.join(process.cwd(), "inputs");

const MATCH_TEXT = "app.gpsnauticalcharts.com/tiles_webclient";

const STATES = [
  "AL","AK","AZ","AR","CA","CO","CT","DE","FL","GA",
  "HI","ID","IL","IN","IA","KS","KY","LA","ME","MD",
  "MA","MI","MN","MS","MO","MT","NE","NV","NH","NJ",
  "NM","NY","NC","ND","OH","OK","OR","PA","RI","SC",
  "SD","TN","TX","UT","VT","VA","WA","WV","WI","WY"
];

if (!fs.existsSync(OUTPUT_DIR)) {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
}

const urlRegex = /https?:\/\/[^"\s\\<>]+/g;

async function processState(state) {
  const seen = new Set();
  let totalFound = 0;

  for (let i = 7; i <= 14; i++) {
    const filePath = path.join(HAR_DIR, `${state}_${i}.har`);

    if (!fs.existsSync(filePath)) {
      continue;
    }

    console.log(`Reading ${state}_${i}.har`);

    const stream = fs.createReadStream(filePath, {
      encoding: "utf8",
      highWaterMark: 1024 * 1024
    });

    let carry = "";

    for await (const chunk of stream) {
      const text = carry + chunk;

      let match;
      urlRegex.lastIndex = 0;

      while ((match = urlRegex.exec(text)) !== null) {
        const url = match[0];

        if (!url.includes(MATCH_TEXT)) {
          continue;
        }

        const cleanUrl = url.replace(/\\u0026/g, "&");

        if (!seen.has(cleanUrl)) {
          seen.add(cleanUrl);
          totalFound++;
        }
      }

      carry = text.slice(-5000);
    }
  }

  if (seen.size === 0) {
    return;
  }

  const outputFile = path.join(OUTPUT_DIR, `${state}_input.txt`);

  fs.writeFileSync(
    outputFile,
    Array.from(seen).join("\n"),
    "utf8"
  );

  console.log(`Created ${state}_input.txt`);
  console.log(`URLs: ${totalFound}`);
  console.log("");
}

(async () => {
  if (!fs.existsSync(HAR_DIR)) {
    console.error(`Missing folder: ${HAR_DIR}`);
    process.exit(1);
  }

  for (const state of STATES) {
    await processState(state);
  }

  console.log("Done.");
})();