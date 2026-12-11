#!/usr/bin/python3
"""M-845: sw.js must stopImmediatePropagation for /p/<port>/ requests so
Muximux's appended fetch listener does not re-intercept /p/*/api/*."""
import unittest
from pathlib import Path


class SwPPass(unittest.TestCase):
    def test_stop_immediate_propagation_present(self):
        src = (Path(__file__).resolve().parents[1] / "lib/pgw/sw.js").read_text()
        self.assertIn("e.stopImmediatePropagation();", src)
        # ensure it is inside the PRE branch
        idx = src.find("const m = u.pathname.match(PRE);")
        self.assertGreater(idx, -1)
        branch = src[idx:]
        self.assertIn("e.stopImmediatePropagation();", branch)


if __name__ == "__main__":
    unittest.main()
