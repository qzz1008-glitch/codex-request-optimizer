"""Check sidebar grouping, confirmed subagent relationships and live packet updates."""
from pathlib import Path
import json
import shutil
import subprocess
import unittest


class SessionConnectionContracts(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "Node.js is needed for frontend contracts")
    def test_grouping_image_parents_subagent_edges_and_selection(self):
        result = subprocess.run([shutil.which("node"), "tests/session_connections.cjs"],
                                cwd=Path(__file__).resolve().parents[1], capture_output=True,
                                text=True, encoding="utf8", timeout=15)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["passed"], 30)

    @unittest.skipUnless(shutil.which("node"), "Node.js is needed for browser contracts")
    def test_packet_notifications_refresh_views_without_the_status_timer(self):
        # This suite plays real list slides, bar animations and post-result holds.
        # Each interaction still has its own short deadline in the browser.
        result = subprocess.run([shutil.which("node"), "tests/live_packets.cjs"],
                                cwd=Path(__file__).resolve().parents[1], capture_output=True,
                                text=True, encoding="utf8", timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        summary = json.loads(result.stdout)
        if "skipped" in summary:
            self.skipTest(summary["skipped"])
        self.assertEqual(summary["livePackets"], "passed")

    @unittest.skipUnless(shutil.which("node"), "Node.js is needed for browser contracts")
    def test_tray_shows_active_sessions_and_sidebar_meters_without_the_main_window(self):
        result = subprocess.run([shutil.which("node"), "tests/tray_sessions.cjs"],
                                cwd=Path(__file__).resolve().parents[1], capture_output=True,
                                text=True, encoding="utf8", timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        summary = json.loads(result.stdout)
        if "skipped" in summary:
            self.skipTest(summary["skipped"])
        self.assertEqual(summary["traySessions"], "passed")
