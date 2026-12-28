"""v5.6: sluit de voorspelling aan op het laatste bekende uur, en loopt dat in 48 uur af?"""
import sys
import unittest
from datetime import date, datetime, timedelta
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import model_v5 as m5  # noqa: E402
import run_forecast as rf  # noqa: E402
from fetch_prices import AMS_TZ  # noqa: E402


class Verloop(unittest.TestCase):
    def test_eerste_uur_hele_verschil_daarna_naar_nul(self):
        self.assertEqual(m5.aansluiting(-48.0, 1), -48.0)
        self.assertEqual(m5.aansluiting(-48.0, 25), -24.0)
        self.assertEqual(m5.aansluiting(-48.0, 49), 0.0)
        self.assertEqual(m5.aansluiting(-48.0, 120), 0.0)

    def test_bekende_uren_blijven_de_modeluitvoer(self):
        self.assertEqual(m5.aansluiting(-48.0, 0), 0.0)
        self.assertEqual(m5.aansluiting(-48.0, -5), 0.0)


class LaatsteVerschil(unittest.TestCase):
    vandaag = datetime(2026, 12, 28, tzinfo=AMS_TZ)

    def draai(self, k: date, **kw):
        P = {k: [50.0] * 23 + [40.0]}
        nep = {"hours": [{"pred": 100.0}] * 24}
        with mock.patch.object(rf._m5, "forecast_day", **(kw or {"return_value": nep})) as fd, \
                mock.patch("sys.stderr"):
            return rf.laatste_verschil((P, {k: {}}, k, {}), 0.0, None, None, {}, self.vandaag), fd

    def test_na_en_voor_de_veiling(self):
        for k in (date(2026, 12, 29), date(2026, 12, 28)):
            (uur, verschil), fd = self.draai(k)
            self.assertEqual((uur.date(), uur.hour, verschil), (k, 23, -60.0))
            # de voorspelling voor dag k mag dag k zelf niet kennen
            self.assertEqual(fd.call_args.args[3:5], (k - timedelta(days=1), k))

    def test_oude_prijzen_of_fout_geven_geen_aansluiting(self):
        self.assertIsNone(self.draai(date(2026, 12, 27))[0])
        self.assertIsNone(self.draai(date(2026, 12, 29), side_effect=ValueError("nep"))[0])
        self.assertIsNone(self.draai(date(2026, 12, 29), return_value=None)[0])


if __name__ == "__main__":
    unittest.main()
