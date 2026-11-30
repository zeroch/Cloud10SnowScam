"""Verify the public responses against the manifest exported by build-assets.mjs."""
import concurrent.futures
import datetime
import hashlib
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit

origin, manifest_path, output = sys.argv[1:4]
expected_release = sys.argv[4] if len(sys.argv) > 4 else None
manifest = json.loads(pathlib.Path(manifest_path).read_text())
forecast_headers = os.environ.get("FORECAST_REFRESH_HEADERS")
if forecast_headers:
    version = urlsplit(origin)
    if (version.scheme != "https" or not re.fullmatch(r"[0-9a-f]{8}-cloud10-forecast\.[a-z0-9-]+\.workers\.dev", version.netloc)
            or version.path not in ("", "/") or version.query or version.fragment or not expected_release):
        sys.exit("Forecast preparation requires an exact Cloudflare Version URL and expected Git SHA.")


def fetch(path, method="GET", headers=None):
    # Curl can discard the body of a failed attempt when it writes to a file.
    with tempfile.NamedTemporaryFile() as download:
        command = ["curl", "-4", "-sS", "--compressed", "--retry", "0" if headers else "2",
                   "--connect-timeout", "6", "--max-time", "20", "-X", method, "-w", "%{http_code}",
                   "--output", download.name]
        if headers:
            command += ["--header", "@" + headers]
        command.append(origin.rstrip("/") + path)
        code = subprocess.check_output(command)
        return int(code), download.read()


def prepare_requested_forecast(resort_id, deadline):
    while True:
        code, response = fetch("/_stage/forecast-refresh/" + resort_id, "POST", forecast_headers)
        try:
            result = json.loads(response)
        except (ValueError, UnicodeError):
            result = {}
        if code == 200:
            if (not isinstance(result, dict) or result.get("ready") is not True
                    or not isinstance(result.get("fieldSet"), str) or not result["fieldSet"]
                    or not isinstance(result.get("readyUntil"), int)):
                raise ValueError(f"{resort_id} did not return a ready forecast.")
            return result
        delay = result.get("retryAfter") if code == 503 and isinstance(result, dict) else None
        if not isinstance(delay, int) or delay <= 0 or time.monotonic() + delay > deadline:
            raise ValueError(f"Could not prepare {resort_id} forecast (HTTP {code}): {response[:300].decode(errors='replace')}")
        time.sleep(delay)


def has_visible_snow_level_inputs(data):
    hour = 3_600_000
    start = (data["generatedAt"] + hour - 1) // hour * hour
    coverage = {
        model["id"]: {point["time"] for point in model["points"]
                      if start <= point["time"] < start + 6 * hour and point.get("wetBulbF") is not None}
        for model in data["models"] if model["id"] in ("ecmwf_ifs025", "gfs_hrrr")
    }
    return bool(coverage.get("ecmwf_ifs025", set()) & coverage.get("gfs_hrrr", set()))


def check_asset(entry):
    status, body = fetch(entry["route"])
    digest = hashlib.sha256(body).hexdigest()
    if status != 200 or digest != entry["sha256"]:
        raise ValueError((entry["route"], status, digest, entry["sha256"]))
    return len(body)


with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
    sizes = list(pool.map(check_asset, manifest))
status, body = fetch("/api/resorts")
assert status == 200
resorts = json.loads(body)["resorts"]
assert {r["id"] for r in resorts} == {"stevenspass", "crystalmountain", "summitcentral", "mtbaker"}

status, body = fetch("/api/health")
health = json.loads(body)
assert health["storage"] == "Cloudflare D1", health
if expected_release is not None:
    assert health["release"] == expected_release, health
prepared = {}
if forecast_headers:
    deadline = time.monotonic() + 40 * 60
    for resort in resorts:
        resort_id = resort["id"]
        result = prepare_requested_forecast(resort_id, deadline)
        prepared[resort_id] = result
        print(f"{resort_id}: {'refreshed' if result.get('refreshed') else 'reused'} compatible forecast")
    status, body = fetch("/api/health")
    health = json.loads(body)
    assert health["release"] == expected_release and health["storage"] == "Cloudflare D1", health
assert status == 200 and health["ok"] and health["currentForecasts"] == 4, health
records = []
for resort in resorts:
    resort_id = resort["id"]
    status, body = fetch("/api/resorts/" + resort_id + "/dashboard")
    assert status == 200
    data = json.loads(body)
    assert data["resort"]["id"] == resort_id and len(data["models"]) == 5
    minimum_hours = min(len(model["points"]) for model in data["models"])
    assert minimum_hours >= 16 * 24, resort_id
    if forecast_headers:
        fields = prepared[resort_id]["fieldSet"]
        assert data.get("forecastFieldSet") == fields and data["generatedAt"] < prepared[resort_id]["readyUntil"], (
            f"{resort_id}: the compatible forecast is missing from the dashboard"
        )
        if "wet_bulb_temperature_2m" in fields.split(","):
            assert has_visible_snow_level_inputs(data), f"{resort_id}: snow level inputs are missing from the hourly card"
    assert data["advice"] and data["snowLevels"] and data["morning"]["road"]["passName"], resort_id
    station = data["morning"]["station"]
    assert any(station.get(k, None) and station[k].get("observedAt") for k in ["depth", "temperature", "snowfall24h"]), resort_id
    sources = {s["id"]: {"status": s["status"], "fetchedAt": s["fetchedAt"]} for s in data["sources"]
               if s["id"] in ("forecast", "nws", "nwac", "wsdot")}
    records.append({"resort": resort_id, "models": len(data["models"]), "hours": minimum_hours, "station": station["name"],
                    "road": data["morning"]["road"]["passName"], "sources": sources})
assert fetch("/api/dashboard?resort=mtbaker")[0] == 200
assert fetch("/location/unknown/snow-summary")[0] == 404
assert fetch("/api/resorts/unknown/dashboard")[0] == 404
assert fetch("/api/dashboard", "POST")[0] == 405
summary = {"verifiedUtc": datetime.datetime.now(datetime.timezone.utc).isoformat(), "origin": origin,
           "matchingRoutesAndAssets": len(sizes), "matchingBytes": sum(sizes), "health": health, "resorts": records,
           "forecastReadyUntil": min((result["readyUntil"] for result in prepared.values()), default=None)}
file = pathlib.Path(output)
file.parent.mkdir(parents=True, exist_ok=True)
file.write_text(json.dumps(summary, indent=2) + "\n")
print(f"{origin}: {len(sizes)} matching assets/routes, four 15-day dashboards, stations, roads, 404/405 and healthy D1.")
