"""Belasting per uur en de dagopbouw van ha.json. Draaien: python -m unittest discover -s tests"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
from belasting import eb_voor  # noqa: E402
import generate_ha as ha  # noqa: E402

CFG = {
    "taxes": {"energiebelasting_per_kwh": 0.0916, "btw_factor": 1.21, "year": 2026,
              "per_jaar": {"_note": "x", "2027": {"energiebelasting_per_kwh": 0.088}}},
    "belasting_per_jaar": {"jaren": {"2021": {"eb": 0.09428, "ode": 0.03}}},
    "suppliers": [{"id": "average", "markup_per_kwh": 0.017}],
}


class Belasting(unittest.TestCase):
    def test_jaar_van_het_uur(self):
        self.assertEqual(eb_voor(CFG), 0.0916)
        self.assertEqual(eb_voor(CFG, "2026-12-31T23:00:00+01:00"), 0.0916)
        self.assertEqual(eb_voor(CFG, "2027-01-01T00:00:00+01:00"), 0.088)
        self.assertAlmostEqual(eb_voor(CFG, "2021-06-01T00:00:00+02:00"), 0.12428)
        self.assertEqual(eb_voor(CFG, "2031-01-01T00:00:00+01:00"), 0.0916)
        self.assertEqual(eb_voor({}, "2026-01-01"), 0.0916)

    def test_all_in(self):
        tax = ha.get_tax_params(CFG)
        self.assertAlmostEqual(ha.all_in_kwh(100, tax, "2026-12-31T23:00:00+01:00"), (0.1 + 0.017 + 0.0916) * 1.21, 5)
        self.assertAlmostEqual(ha.all_in_kwh(100, tax, "2027-01-01T00:00:00+01:00"), (0.1 + 0.017 + 0.088) * 1.21, 5)

    def test_dag(self):
        tax = ha.get_tax_params(CFG)
        prijzen = [{"time": f"2026-12-31T{h:02d}:00:00+01:00", "price": -5 if h == 4 else h} for h in range(24)]
        dag = ha.build_day("2026-12-31", list(reversed(prijzen)), tax)
        self.assertTrue(dag["complete"])
        self.assertEqual(dag["cheapest"]["start"][11:13], "04")
        self.assertEqual(dag["most_expensive"]["start"][11:13], "23")
        self.assertEqual(dag["negative_hours_market"], 1)
        self.assertEqual(dag["negative_hours_all_in"], 0)
        self.assertFalse(ha.build_day("2026-12-31", prijzen[:10], tax)["complete"])
        self.assertIsNone(ha.build_day("2026-12-31", [], tax))


if __name__ == "__main__":
    unittest.main()
