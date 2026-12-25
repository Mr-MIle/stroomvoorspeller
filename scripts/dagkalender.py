"""
dagkalender.py - hoeveel uur telt een dag in Nederland, en staan de prijzen van morgen er al?

Waarom: op de laatste zondag van maart telt de dag 23 uur en in oktober 25. Controles die
overal 24 uur eisten, vonden 28 maart 2027 nooit compleet: geen pushmelding, geen X-post en
elke keer opnieuw ophalen.

Gebruik in de workflows:  python scripts/dagkalender.py morgen   -> "true" of "false"
"""
import json
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

AMS = ZoneInfo("Europe/Amsterdam")
PRICES_FILE = Path(__file__).resolve().parent.parent / "public" / "data" / "prices.json"


def uren_in_dag(dag: str) -> int:
    """23, 24 of 25: het aantal uren van deze dag (YYYY-MM-DD) in Nederland."""
    d = date.fromisoformat(dag)
    volgende = d + timedelta(days=1)
    begin = datetime(d.year, d.month, d.day, tzinfo=AMS).astimezone(timezone.utc)
    eind = datetime(volgende.year, volgende.month, volgende.day, tzinfo=AMS).astimezone(timezone.utc)
    return round((eind - begin).total_seconds() / 3600)


def uren_nodig(dag: str) -> int:
    """Vanaf hoeveel uurprijzen een dag compleet is. In oktober is 24 genoeg: sommige bronnen
    geven het dubbele uur van 02:00 maar een keer."""
    return min(24, uren_in_dag(dag))


def op_tijd(punt: dict) -> datetime:
    """Sorteersleutel voor {"time": ...}. Op tekst sorteren gaat mis bij de wintertijd:
    02:00+01:00 komt dan voor 02:00+02:00."""
    return datetime.fromisoformat(punt["time"])


def morgen_compleet() -> bool:
    morgen = (datetime.now(AMS).date() + timedelta(days=1)).isoformat()
    if not PRICES_FILE.exists():
        return False
    prijzen = json.loads(PRICES_FILE.read_text(encoding="utf-8")).get("prices", [])
    n = sum(1 for p in prijzen if p.get("time", "")[:10] == morgen)
    print(f"[dagkalender] {n} van {uren_nodig(morgen)} uurprijzen voor {morgen}", file=sys.stderr)
    return n >= uren_nodig(morgen)


if __name__ == "__main__":
    print("true" if morgen_compleet() else "false")
