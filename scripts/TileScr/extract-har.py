import re
from pathlib import Path

INPUT_FILE = "input.har"   # change this
MATCH_TEXT = "app.gpsnauticalcharts.com/tiles_webclient"

OUT_URLS = "matched_tile_urls.txt"
OUT_CLEANED = "cleaned.har"

text = Path(INPUT_FILE).read_text(encoding="utf-8", errors="ignore")

# Finds full URLs in JSON/text, stopping before quotes, spaces, backslashes, etc.
url_pattern = re.compile(r'https?://[^"\s\\<>]+')

urls = url_pattern.findall(text)

matched = []
for url in urls:
    if MATCH_TEXT in url:
        matched.append(url)

# Remove duplicates while keeping order
seen = set()
matched_unique = []
for url in matched:
    if url not in seen:
        seen.add(url)
        matched_unique.append(url)

# Save matched URLs
Path(OUT_URLS).write_text("\n".join(matched_unique), encoding="utf-8")

# Remove matched URLs from original HAR/text
cleaned = text
for url in matched_unique:
    cleaned = cleaned.replace(url, "")

Path(OUT_CLEANED).write_text(cleaned, encoding="utf-8")

print(f"Found {len(matched_unique)} unique matching URLs")
print(f"Saved URLs to: {OUT_URLS}")
print(f"Saved cleaned HAR to: {OUT_CLEANED}")