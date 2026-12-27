"""tarief-markt.json (evcc) mag geen gaten hebben, ook niet als morgen alleen uurprijzen heeft."""
import sys
import unittest
from datetime import datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from generate_ha_v2 import build_tarief  # noqa: E402


def reeks(begin, eind, stap):
    t, uit = datetime.fromisoformat(begin), []
    while t < datetime.fromisoformat(eind):
        uit.append({"time": t.isoformat(), "price": float(len(uit))})
        t += timedelta(minutes=stap)
    return uit


class Tarief(unittest.TestCase):
    vandaag = reeks("2026-12-27T00:00:00+01:00", "2026-12-28T00:00:00+01:00", 15)

    def controleer(self, morgen):
        rijen = build_tarief([], {"prices_15m": self.vandaag + morgen}, "2026-12-27", "2026-12-28")
        self.assertEqual(len(rijen), 192)
        for a, b in zip(rijen, rijen[1:]):
            self.assertEqual(a["end"], b["start"])
        return rijen

    def test_echte_kwartieren(self):
        self.controleer(reeks("2026-12-28T00:00:00+01:00", "2026-12-29T00:00:00+01:00", 15))

    def test_alleen_uurprijzen(self):
        rijen = self.controleer(reeks("2026-12-28T00:00:00+01:00", "2026-12-29T00:00:00+01:00", 60))
        self.assertEqual([r["value"] for r in rijen[100:104]], [0.001] * 4)

    def test_deels_kwartieren(self):
        self.controleer(reeks("2026-12-28T00:00:00+01:00", "2026-12-28T06:00:00+01:00", 15)
                        + reeks("2026-12-28T06:00:00+01:00", "2026-12-29T00:00:00+01:00", 60))

    def test_dubbel_uur_bij_wintertijd(self):
        q = (reeks("2026-10-25T00:00:00+02:00", "2026-10-25T03:00:00+02:00", 60)
             + reeks("2026-10-25T02:00:00+01:00", "2026-10-26T00:00:00+01:00", 60))
        rijen = build_tarief([], {"prices_15m": q}, "2026-10-25", "2026-10-26")
        self.assertEqual(len(rijen), 100)
        for a, b in zip(rijen, rijen[1:]):
            self.assertEqual(datetime.fromisoformat(a["end"]), datetime.fromisoformat(b["start"]))


if __name__ == "__main__":
    unittest.main()
