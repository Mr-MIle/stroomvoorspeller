"""Tellen alleen voorspellingen mee die voor 12:00 (sluiting van de veiling) gemaakt zijn?"""
import json
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import generate_performance as gp  # noqa: E402


class VoorVeiling(unittest.TestCase):
    def test_grens_in_nederlandse_tijd(self):
        for t, dag in (("2026-12-15T10:59:00+00:00", date(2026, 12, 15)),   # 11:59 winter
                       ("2026-12-15T11:00:00+00:00", None),                 # 12:00 winter
                       ("2026-07-15T09:59:00+00:00", date(2026, 7, 15)),    # 11:59 zomer
                       ("2026-07-15T10:00:00+00:00", None),                 # 12:00 zomer
                       ("2026-12-07T23:07:30+00:00", date(2026, 12, 8)),    # na middernacht
                       ("2026-12-15T06:00:00", None), (None, None)):
            self.assertEqual(gp.dag_voor_veiling(t), dag, t)

    def test_te_late_snapshot_valt_af(self):
        uur = [{"time": "2026-12-16T00:00:00+01:00", "predicted": 50.0}]
        with tempfile.TemporaryDirectory() as tmp:
            for dag, tijd in (("2026-12-15", "06:53:38"), ("2026-12-16", "19:32:45")):
                for soort in ("preauction", "forecast"):
                    (Path(tmp) / f"{soort}_{dag}.json").write_text(json.dumps(
                        {"generated_at": f"{dag}T{tijd}+00:00", "forecasts": uur}), encoding="utf-8")
            self.assertEqual([d for d, _ in gp.load_archive("preauction", Path(tmp))], [date(2026, 12, 15)])
            self.assertEqual(len(gp.load_archive("forecast", Path(tmp))), 2)


if __name__ == "__main__":
    unittest.main()
