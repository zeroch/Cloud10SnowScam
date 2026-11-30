import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit


VERIFY = Path(__file__).resolve().parents[1] / "verify-live.py"
VERSION = "https://1234abcd-cloud10-forecast.test-account.workers.dev"
RESORTS = ("stevenspass", "crystalmountain", "summitcentral", "mtbaker")


class VerifyLiveTest(unittest.TestCase):
    def verify(self, prepare, wet_bulb=True):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            checks = root / "manifest.json"
            output = root / "report.json"
            auth = root / "headers"
            auth.write_text("Authorization: Bearer test-only\n")
            checks.write_text(json.dumps([{"route": "/", "sha256": hashlib.sha256(b"page").hexdigest()}]))
            refreshed = []
            deferred = []
            hours = 432 if prepare else 384
            forecast = {
                "generatedAt": 123,
                "models": [
                    {"id": model, "points": [{"time": i * 3600000, "wetBulbF": 30 if wet_bulb else None}
                                             for i in range(hours)]}
                    for model in ("ecmwf_ifs025", "gfs_global", "icon_global", "gem_global", "gfs_hrrr")
                ],
                "advice": {"summary": True}, "snowLevels": [{"feet": 4000}],
                "morning": {"road": {"passName": "Pass"}, "station": {"name": "Station", "depth": {"observedAt": 123}}},
                "sources": [{"id": "forecast", "status": "cached", "fetchedAt": 123}],
            }

            def respond(command):
                method = command[command.index("-X") + 1]
                path = urlsplit(command[-1]).path
                sensitive = "--header" in command
                download = Path(command[command.index("--output") + 1])
                status = 200
                if path.startswith("/_stage/forecast-refresh/"):
                    self.assertEqual(method, "POST")
                    self.assertIn("@" + str(auth), command)
                    self.assertTrue(sensitive)
                    resort_id = path.rsplit("/", 1)[-1]
                    if not deferred:
                        deferred.append(resort_id)
                        status = 503
                        data = {"ready": False, "retryAfter": 1}
                    else:
                        refreshed.append(resort_id)
                        data = {"ready": True, "refreshed": True, "fieldSet": "wet_bulb_temperature_2m", "readyUntil": 21600123}
                else:
                    self.assertFalse(sensitive)
                    if path == "/":
                        download.write_bytes(b"page")
                        return b"200"
                    if path == "/api/health":
                        current = 4 if not prepare else len(refreshed)
                        data = {"ok": current == 4, "currentForecasts": current, "storage": "Cloudflare D1", "release": "sha"}
                        status = 200 if data["ok"] else 503
                    elif path == "/api/resorts":
                        data = {"resorts": [{"id": name} for name in RESORTS]}
                    elif path.startswith("/api/resorts/"):
                        name = path.split("/")[3]
                        data = {}
                        if name in RESORTS:
                            data = dict(forecast, resort={"id": name})
                            if name in refreshed:
                                data["forecastFieldSet"] = "wet_bulb_temperature_2m"
                        else:
                            status = 404
                    else:
                        data = {}
                        if path == "/location/unknown/snow-summary":
                            status = 404
                        if path == "/api/dashboard" and method == "POST":
                            status = 405
                download.write_text(json.dumps(data))
                return str(status).encode()

            environment = {"FORECAST_REFRESH_HEADERS": str(auth)} if prepare else {}
            argv = [str(VERIFY), VERSION, str(checks), str(output), "sha"]
            with (patch.object(sys, "argv", argv), patch.dict(os.environ, environment, clear=True),
                  patch("subprocess.check_output", side_effect=respond), patch("time.sleep") as delay,
                  contextlib.redirect_stdout(io.StringIO())):
                runpy.run_path(str(VERIFY), run_name="__main__")

            if prepare:
                delay.assert_called_once_with(1)
            else:
                delay.assert_not_called()
            self.assertEqual(refreshed, list(RESORTS) if prepare else [])
            report = json.loads(output.read_text())
            self.assertEqual([resort["hours"] for resort in report["resorts"]], [hours] * 4)
            self.assertEqual(report["forecastReadyUntil"], 21600123 if prepare else None)

    def test_verification_waits_for_four_compatible_forecasts(self):
        self.verify(prepare=True)

    def test_stage_verifies_snow_level_inputs_in_the_actual_dashboard(self):
        with self.assertRaisesRegex(AssertionError, "snow level inputs are missing"):
            self.verify(prepare=True, wet_bulb=False)

    def test_historical_versions_use_read_only_verification(self):
        self.verify(prepare=False)

    def test_refresh_credentials_are_restricted_to_version_urls(self):
        with tempfile.TemporaryDirectory() as temp:
            manifest = Path(temp) / "manifest.json"
            manifest.write_text("[]")
            argv = [str(VERIFY), "https://forecast.cloud10snow.com", str(manifest), "report.json", "sha"]
            with (patch.object(sys, "argv", argv), patch.dict(os.environ, {"FORECAST_REFRESH_HEADERS": "unused"}),
                  patch("subprocess.check_output") as request):
                with self.assertRaisesRegex(SystemExit, "requires an exact Cloudflare Version URL"):
                    runpy.run_path(str(VERIFY), run_name="__main__")
                request.assert_not_called()
