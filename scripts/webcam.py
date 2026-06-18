import csv
import json
import re
import time
import tldextract
from geopy.geocoders import Nominatim
from geopy.extra.rate_limiter import RateLimiter
import yt_dlp


SEARCH_TERMS = [
    "river webcam live",
    "river live cam",
    "lake webcam live",
    "marina webcam live",
    "boat ramp webcam live",
    "Susquehanna River live cam",
    "Schuylkill River live cam",
    "Pennsylvania river webcam",
]

MAX_RESULTS_PER_QUERY = 15

geolocator = Nominatim(user_agent="watrways_webcam_finder")
geocode = RateLimiter(geolocator.geocode, min_delay_seconds=1)


def get_domain(url):
    ext = tldextract.extract(url)
    return f"{ext.domain}.{ext.suffix}"


def extract_location_guess(text):
    patterns = [
        r"[A-Za-z .'-]+,\s*[A-Z]{2}",
        r"[A-Za-z .'-]+ River",
        r"[A-Za-z .'-]+ Lake",
        r"[A-Za-z .'-]+ Marina",
    ]

    for p in patterns:
        match = re.search(p, text)
        if match:
            return match.group(0).strip()

    return ""


def geocode_location(location):
    if not location:
        return {
            "location_guess": "",
            "resolved_address": "",
            "latitude": "",
            "longitude": "",
            "location_confidence": "low",
        }

    try:
        result = geocode(location)

        if result:
            return {
                "location_guess": location,
                "resolved_address": result.address,
                "latitude": result.latitude,
                "longitude": result.longitude,
                "location_confidence": "medium",
            }

    except Exception:
        pass

    return {
        "location_guess": location,
        "resolved_address": "",
        "latitude": "",
        "longitude": "",
        "location_confidence": "low",
    }


def search_youtube(query):
    search_url = f"ytsearch{MAX_RESULTS_PER_QUERY}:{query}"

    opts = {
        "quiet": True,
        "skip_download": True,
        "extract_flat": True,
    }

    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(search_url, download=False)

    return info.get("entries", [])


def main():
    results = []
    seen = set()

    for query in SEARCH_TERMS:
        print(f"Searching YouTube: {query}")

        try:
            videos = search_youtube(query)
        except Exception as e:
            print(f"Search failed: {query} | {e}")
            continue

        for video in videos:
            video_id = video.get("id")
            title = video.get("title", "")

            if not video_id or video_id in seen:
                continue

            seen.add(video_id)

            video_url = f"https://www.youtube.com/watch?v={video_id}"
            location_guess = extract_location_guess(title)
            geo = geocode_location(location_guess)

            item = {
                "source": "youtube",
                "website_domain": "youtube.com",
                "video_url": video_url,
                "video_domain": "youtube.com",
                "video_id": video_id,
                "video_name": title,
                "channel": video.get("channel", ""),
                "uploader": video.get("uploader", ""),
                "duration": video.get("duration", ""),
                "live_status": video.get("live_status", ""),
                "thumbnail": video.get("thumbnail", ""),
                "location_guess": geo["location_guess"],
                "resolved_address": geo["resolved_address"],
                "latitude": geo["latitude"],
                "longitude": geo["longitude"],
                "location_confidence": geo["location_confidence"],
            }

            results.append(item)

            print(f"Found: {title}")
            time.sleep(0.2)

    with open("watrways_youtube_webcams.json", "w", encoding="utf-8") as f:
        json.dump(results, f, indent=2)

    fieldnames = list(results[0].keys()) if results else [
        "source",
        "website_domain",
        "video_url",
        "video_domain",
        "video_id",
        "video_name",
        "channel",
        "uploader",
        "duration",
        "live_status",
        "thumbnail",
        "location_guess",
        "resolved_address",
        "latitude",
        "longitude",
        "location_confidence",
    ]

    with open("watrways_youtube_webcams.csv", "w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(results)

    print(f"\nSaved {len(results)} webcams.")
    print("- watrways_youtube_webcams.json")
    print("- watrways_youtube_webcams.csv")


if __name__ == "__main__":
    main()