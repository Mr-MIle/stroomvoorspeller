"""display-v1.json: het bestand waar de stroomdisplays op draaien."""
import json
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from dagkalender import AMS  # noqa: E402
from generate_ha import get_tax_params  # noqa: E402
from generate_ha_v2 import build_display  # noqa: E402

CONFIG = {
    "taxes": {"energiebelasting_per_kwh": 0.0916, "btw_factor": 1.21, "year": 2026,
              "per_jaar": {"2027": {"energiebelasting_per_kwh": 0.088}}},
    "suppliers": [
        {"id": "average", "name": "Algemeen gemiddelde", "markup_per_kwh": 0.017},
        {"id": "a", "name": "Per kwartier", "markup_per_kwh": 0.014876, "kenmerken": {"kwartier": {"status": "ja"}}},
        {"id": "b", "name": "Per uur", "markup_per_kwh": 0.02, "kenmerken": {"kwartier": {"status": "nee"}}},
        {"id": "c", "name": "Onbekend", "markup_per_kwh": 0.02, "kenmerken": {"kwartier": {"status": "onbekend"}}},
        {"id": "custom", "name": "Eigen waarde", "markup_per_kwh": 0.02},
    ],
}


def punten(begin, eind, minuten, prijs=None):
    """Prijzen van begin tot eind (datums, Nederlandse tijd); standaard loopt de prijs op."""
    t = datetime.fromisoformat(begin).replace(tzinfo=AMS).astimezone(timezone.utc)
    stop = datetime.fromisoformat(eind).replace(tzinfo=AMS).astimezone(timezone.utc)
    uit = []
    while t < stop:
        uit.append({"time": t.astimezone(AMS).isoformat(), "price": float(len(uit)) if prijs is None else prijs})
        t += timedelta(minutes=minuten)
    return uit


def bouw(vandaag, morgen, uren, kwartieren=(), forecast=None):
    now = datetime.fromisoformat(vandaag + "T14:00:00").replace(tzinfo=AMS)
    return build_display(uren, {"prices_15m": list(kwartieren)}, forecast, CONFIG,
                         get_tax_params(CONFIG), vandaag, morgen, now)


class Display(unittest.TestCase):
    def test_gewone_dag(self):
        d = bouw("2026-12-28", "2026-12-29", punten("2026-12-28", "2026-12-29", 60),
                 punten("2026-12-28", "2026-12-29", 15))
        self.assertEqual(len(d["days"]), 1)
        self.assertEqual(d["days"][0]["t0"], 1798412400)
        self.assertEqual(d["days"][0]["step"], 900)
        self.assertEqual(d["days"][0]["p"], [i * 100 for i in range(96)])

    def test_zomertijd_en_wintertijd(self):
        for dag, erna, n in (("2027-03-28", "2027-03-29", 92), ("2026-10-25", "2026-10-26", 100)):
            d = bouw(dag, erna, punten(dag, erna, 60), punten(dag, erna, 15))["days"][0]
            self.assertEqual(d["p"], [i * 100 for i in range(n)])

    def test_morgen_alleen_uurprijzen(self):
        uren = punten("2026-12-28", "2026-12-30", 60)
        kw = punten("2026-12-28", "2026-12-29", 15) + punten("2026-12-29", "2026-12-30", 60)
        morgen = bouw("2026-12-28", "2026-12-29", uren, kw)["days"][1]
        self.assertEqual((morgen["step"], morgen["p"]), (3600, [i * 100 for i in range(24, 48)]))

    def test_deels_kwartieren(self):
        uren = punten("2026-12-28", "2026-12-29", 60)
        kw = punten("2026-12-28", "2026-12-29", 15, 50.0)[:8]
        p = bouw("2026-12-28", "2026-12-29", uren, kw)["days"][0]["p"]
        self.assertEqual(p[:12], [5000] * 8 + [200] * 4)
        self.assertEqual(len(p), 96)

    def test_gat_verschuift_de_rest_niet(self):
        uren = punten("2026-12-28", "2026-12-29", 60)
        del uren[5]
        p = bouw("2026-12-28", "2026-12-29", uren)["days"][0]["p"]
        self.assertEqual((p[4], p[5], p[6], len(p)), (400, None, 600, 24))

    def test_belasting_rond_1_januari(self):
        d = bouw("2026-12-31", "2027-01-01", punten("2026-12-24", "2027-01-02", 60, 100.0))
        self.assertEqual([x["tax"] for x in d["days"]], [9160, 8800])
        self.assertEqual((d["week"], d["wtax"]), (10000, 9160))
        # 4 januari: 3 van de 7 dagen vallen in 2027
        d = bouw("2027-01-04", "2027-01-05", punten("2026-12-24", "2027-01-05", 60, 100.0))
        self.assertEqual(d["wtax"], round((4 * 9160 + 3 * 8800) / 7))
        self.assertEqual((d["wmin"], d["wmax"]), (18800, 19160))

    def test_week_telt_7_dagen_en_vandaag_niet(self):
        uren = (punten("2026-12-18", "2026-12-21", 60, 999.0) + punten("2026-12-21", "2026-12-28", 60, 80.0)
                + punten("2026-12-28", "2026-12-29", 60, 999.0))
        self.assertEqual(bouw("2026-12-28", "2026-12-29", uren)["week"], 8000)
        d = bouw("2026-12-28", "2026-12-29", punten("2026-12-26", "2026-12-29", 60))
        self.assertEqual((d["week"], d["wtax"], d["wmin"], d["wmax"]), (None, None, None, None))

    def test_laagste_en_hoogste_van_de_week(self):
        uren = (punten("2026-12-18", "2026-12-21", 60, -999.0) + punten("2026-12-21", "2026-12-28", 60, 80.0)
                + punten("2026-12-28", "2026-12-29", 60, 999.0))
        uren[100]["price"], uren[150]["price"] = -20.0, 250.0
        d = bouw("2026-12-28", "2026-12-29", uren)
        self.assertEqual((d["wmin"], d["wmax"]), (-2000 + 9160, 25000 + 9160))

    def test_voorspelling_alleen_voor_dagen_zonder_prijs(self):
        fc = {"forecasts": [{"time": p["time"], "predicted": p["price"]}
                            for p in punten("2026-12-29", "2027-01-08", 60, 50.0)]}
        zonder = bouw("2026-12-28", "2026-12-29", punten("2026-12-28", "2026-12-29", 60), forecast=fc)
        met = bouw("2026-12-28", "2026-12-29", punten("2026-12-28", "2026-12-30", 60), forecast=fc)
        self.assertEqual(zonder["fc"][0], [1798498800, 5000, 9160])
        self.assertEqual(met["fc"][0], [1798585200, 5000, 9160])
        # 1 januari is de vierde dag na 28 december: vanaf daar het tarief van 2027
        self.assertEqual([x[2] for x in zonder["fc"]], [9160] * 3 + [8800] * 3)
        self.assertEqual((len(zonder["fc"]), len(met["fc"])), (6, 6))

    def test_negatieve_prijs_en_aanbieders(self):
        d = bouw("2026-12-28", "2026-12-29", punten("2026-12-28", "2026-12-29", 60, -12.34))
        self.assertEqual(d["days"][0]["p"][0], -1234)
        self.assertEqual([[s[0], s[2], s[3]] for s in d["sup"]],
                         [["average", 1700, 60], ["a", 1488, 15], ["b", 2000, 60], ["c", 2000, 0]])

    def test_velden_van_versie_1_blijven_bestaan(self):
        d = bouw("2026-12-28", "2026-12-29", punten("2026-12-20", "2026-12-29", 60))
        self.assertLessEqual({"v", "gen", "vat", "week", "wtax", "days", "fc", "sup"}, set(d))
        self.assertEqual((d["v"], d["vat"]), (1, 121))
        self.assertLessEqual({"t0", "step", "tax", "p"}, set(d["days"][0]))
        json.dumps(d, allow_nan=False)


if __name__ == "__main__":
    unittest.main()
