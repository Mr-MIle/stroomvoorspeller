"""Wat doet het ophalen van prijzen als bronnen uitvallen, en klopt een dag van 23 of 25 uur?"""
import json
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import dagkalender  # noqa: E402
import fetch_prices as fp  # noqa: E402


def dag(datum: str, prijs: float = 80.0) -> list[dict]:
    """Alle uren van een Nederlandse dag."""
    d = datetime.fromisoformat(datum).replace(tzinfo=fp.AMS_TZ).astimezone(timezone.utc)
    return [{"time": (d + timedelta(hours=i)).astimezone(fp.AMS_TZ).isoformat(), "price": prijs + i}
            for i in range(dagkalender.uren_in_dag(datum))]


class Uitval(unittest.TestCase):
    def draai(self, bestaand, token="x", entsoe=None):
        """Draait main() met alle bronnen uit (of een vast ENTSO-E-antwoord); geeft (code, prices.json)."""
        stuk = mock.Mock(side_effect=TimeoutError("nep"))
        with tempfile.TemporaryDirectory() as tmp:
            uit = Path(tmp) / "prices.json"
            if bestaand:
                uit.write_text(json.dumps(bestaand), encoding="utf-8")
            with mock.patch.multiple(fp, OUTPUT_FILE=uit, ARCHIVE_DIR=Path(tmp) / "a", ARCHIVE15_DIR=Path(tmp) / "b",
                                     fetch_entsoe_with_retry=stuk if entsoe is None else mock.Mock(return_value=entsoe),
                                     fetch_energyzero=stuk, fetch_epex=stuk), \
                    mock.patch.dict("os.environ", {"ENTSOE_TOKEN": token}), mock.patch("sys.stderr"):
                code = fp.main()
            return code, json.loads(uit.read_text(encoding="utf-8")) if uit.exists() else None

    def test_echte_prijzen_blijven_staan(self):
        for bron in fp.ECHTE_BRONNEN:
            oud = {"source": bron, "prices": dag("2026-12-25")}
            code, nieuw = self.draai(oud)
            self.assertEqual((code, nieuw["source"], nieuw["prices"]), (0, bron, oud["prices"]))

    def test_nooit_verzonnen_prijzen_in_productie(self):
        self.assertEqual(self.draai(None), (1, None))

    def test_leeg_antwoord_telt_als_storing(self):
        oud = {"source": "entsoe", "prices": dag("2026-12-25")}
        code, nieuw = self.draai(oud, entsoe=[])
        self.assertEqual((code, nieuw["prices"]), (0, oud["prices"]))


class Klokwissel(unittest.TestCase):
    def test_uren_per_dag(self):
        for datum, n in (("2027-03-27", 24), ("2027-03-28", 23), ("2027-10-31", 25), ("2026-03-29", 23)):
            self.assertEqual(dagkalender.uren_in_dag(datum), n, datum)

    def test_dag_van_23_uur_is_compleet(self):
        p = dag("2027-03-27") + dag("2027-03-28")
        self.assertEqual(fp.find_missing_days(p, "2027-03-27", "2027-03-28"), [])
        self.assertEqual(fp.find_missing_days(p[:-1], "2027-03-27", "2027-03-28"), ["2027-03-28"])

    def test_wintertijd_blijft_op_volgorde(self):
        p = dag("2027-10-31")
        self.assertEqual(fp.aggregate_to_hourly(p[::-1]), p)
        self.assertEqual(sorted(p[::-1], key=dagkalender.op_tijd), p)


if __name__ == "__main__":
    unittest.main()
