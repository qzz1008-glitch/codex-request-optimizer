"""SSH configurations are only touched to retire owned settings from older versions."""
import json
import os
from pathlib import Path
import tempfile
import time
import tomllib
import unittest

from packet_inspector.linux_image_control import linux_image_control, LINUX_IMAGE_TTL
from packet_inspector.linux_images import retire_linux_image_fields


class LinuxImageTests(unittest.TestCase):
    def test_owned_fields_restore_and_custom_tools_survive(self):
        raw = (b'[profiles.work.features]\nview_image=false\n'
               b'[features]\nview_image=false\n'
               b'[mcp_servers.isolated_vision]\ncommand="custom"\n')
        previous = [
            {"keys":["features","view_image"],"present":False,"before":None,"applied":False},
            {"keys":["profiles","work","features","view_image"],"present":True,"before":True,"applied":False},
            {"keys":["mcp_servers","isolated_vision"],"present":False,"before":None,"applied":{"command":"old"}}]
        updated, uninstall = retire_linux_image_fields(raw, previous)
        doc = tomllib.loads(updated.decode())
        self.assertFalse(uninstall)
        self.assertTrue(doc["profiles"]["work"]["features"]["view_image"])
        self.assertNotIn("view_image",doc["features"])
        self.assertEqual(doc["mcp_servers"]["isolated_vision"]["command"],"custom")
        self.assertEqual(retire_linux_image_fields(updated,previous),(None,False))

    def test_no_install_or_upload_endpoint(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            for action in ("image_store","image_tool"):
                with self.assertRaises(ValueError):
                    linux_image_control(root,{"action":action})
            self.assertFalse(any(root.iterdir()))

    @unittest.skipUnless(os.name=="posix","Linux filesystem")
    def test_probe_only_cleans_expired_history_and_never_creates_a_folder(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            options={"action":"image_probe","data_dir":str(root)}
            self.assertEqual(linux_image_control(root,options)["directory"],str(root/"images"))
            self.assertFalse((root/"images").exists())
            (root/"images").mkdir(mode=0o700)
            own=root/"images"/("i-"+"a"*30+".png")
            unrelated=root/"images"/"personal.png"
            own.touch()
            unrelated.touch()
            for path in [own,unrelated]:
                then=time.time()-LINUX_IMAGE_TTL-60
                os.utime(path,(then,then))
            linux_image_control(root,options)
            self.assertFalse(own.exists())
            self.assertTrue(unrelated.exists())
