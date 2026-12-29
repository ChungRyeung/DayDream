"""Packaging tests. Run with python3 -B migration/linux/test_package.py."""
import hashlib
from pathlib import Path
import runpy
import struct
import tarfile
import tempfile
import unittest

pack = runpy.run_path(str(Path(__file__).with_name("package.py")))


class PackageTests(unittest.TestCase):
    def test_elf_target_and_entry_point(self):
        data = bytearray(127)
        data[:7] = b"\x7fELF\x02\x01\x01"
        struct.pack_into("<HHIQQ", data, 16, 3, 62, 1, 120, 64)
        struct.pack_into("<HH", data, 54, 56, 1)
        struct.pack_into("<IIQQQQQQ", data, 64, 1, 5, 120, 120, 0, 7, 7, 1)
        pack["check_elf"](data, "fixture")
        for invalid in (b"MZ", data[:-1]):
            with self.assertRaises(ValueError):
                pack["check_elf"](invalid, "fixture")
        for index in (4, 5, 6, 18, 24, 54, 56, 64, 68):
            altered = data.copy()
            altered[index] = 0
            with self.assertRaises(ValueError):
                pack["check_elf"](altered, "fixture")

    def test_no_private_paths_or_keys(self):
        for item in (str(pack["REPO"]).encode(), str(pack["CARGO_HOME"]).encode("utf-16-le"),
                     b"ghp_" + b"x" * 36):
            with self.assertRaises(ValueError):
                pack["privacy"](item, "fixture")

    def test_elf_joined_literals_do_not_mask_other_tokens(self):
        for literal in pack["JOINED_LITERALS"]:
            data = b"\x7fELF\x00" + literal
            pack["privacy"](data, "daydream")
            for value in (data + b"x", data + b"\x00sk-" + b"a" * 50):
                with self.assertRaises(ValueError):
                    pack["privacy"](value, "daydream")
            with self.assertRaises(ValueError):
                pack["privacy"](data, "README.md")

    def test_two_archives_match_without_metadata(self):
        files = {"daydream": b"fixture", "LICENSE": b"license"}
        with tempfile.TemporaryDirectory() as root:
            first, second = Path(root) / "first.gz", Path(root) / "second.gz"
            pack["archive"](first, files)
            pack["archive"](second, dict(reversed(files.items())))
            self.assertEqual(hashlib.sha256(first.read_bytes()).digest(),
                             hashlib.sha256(second.read_bytes()).digest())
            with tarfile.open(first, "r:gz") as archive:
                entries = archive.getmembers()
                self.assertTrue(entries[0].isdir())
                self.assertEqual([e.mode for e in entries], [0o755, 0o644, 0o755])
                self.assertTrue(all(not e.uname and not e.gname and not e.mtime for e in entries))


if __name__ == "__main__":
    unittest.main()
