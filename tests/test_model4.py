"""Model 4 is de terugval als model 5 uitvalt. Deze waarden zijn op 25 december 2026
vastgelegd met de code van voor het opruimen van model 1 t/m 3."""

import json
import random
import sys
import unittest
from datetime import datetime, timedelta
from pathlib import Path

HIER = Path(__file__).resolve().parent
sys.path.insert(0, str(HIER.parent / "scripts"))
import forecast  # noqa: E402


def reken(aantal=120):
    r = random.Random(7)
    uit = []
    for _ in range(aantal // 10):
        start = datetime(2025, 1, 1) + timedelta(days=r.randrange(700))
        historie = [{"time": (start + timedelta(hours=i)).isoformat(), "price": round(r.gauss(80, 60), 2)}
                    for i in range(24 * r.choice([10, 20, 30]))]
        eind = start + timedelta(hours=len(historie))
        for _ in range(10):
            f = forecast.forecast_one(
                target_dt=eind + timedelta(hours=r.randrange(168)), history=historie,
                shortwave_ratio=r.uniform(0, 3), wind_ms=r.uniform(0, 18), temp_c=r.uniform(-8, 32),
                ttf_ratio=r.uniform(.5, 1.6), days_ahead=r.randrange(1, 8),
                prior_day_price=r.choice([None, r.uniform(-50, 300)]))
            uit.append([f.baseline, f.predicted, round(f.lower, 2), round(f.upper, 2), f.total_points, f.regime])
    return uit


class Model4(unittest.TestCase):
    def test_vaste_uitkomsten(self):
        verwacht = json.loads((HIER / "model4-uitkomsten.json").read_text(encoding="utf-8"))
        self.assertEqual(reken(), verwacht)

    def test_kijkt_niet_vooruit(self):
        start = datetime(2026, 7, 1)
        h = [{"time": (start + timedelta(hours=i)).isoformat(), "price": 50.0} for i in range(24 * 28)]
        doel = start + timedelta(days=29, hours=12)
        later = [{"time": (doel + timedelta(hours=i)).isoformat(), "price": 900.0} for i in range(72)]
        self.assertAlmostEqual(forecast.compute_baseline(doel, h + later), 50.0)


if __name__ == "__main__":
    unittest.main()
