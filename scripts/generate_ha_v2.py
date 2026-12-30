"""
generate_ha_v2.py — Nieuwe feeds voor Home Assistant, evcc en agenda's.

Naast ha.json (schema v1, bevroren: bestaande installaties lezen dat bestand
met vaste veldnamen) schrijft dit script vijf NIEUWE bestanden. Het raakt
ha.json, forecast.json en prices.json niet aan.

  public/data/ha-v2.json        uurprijzen vandaag + morgen met prijsniveau,
                                uurvoorspelling tot 7 dagen vooruit, en de
                                tarieven per leverancier (opslag, teruglevering).
                                Elk onderdeel blijft onder de 16 kB, zodat een
                                Home Assistant-sensor het als attribuut kan
                                bewaren (de recorder slaat grotere attributen
                                niet op).
  public/data/ha-kwartier.json  kwartierprijzen vandaag + morgen.
  public/data/tarief-markt.json kale marktprijs als lijst {start, end, value}:
                                het formaat van een "custom" tarief in evcc,
                                ook bruikbaar in Node-RED. Alleen vaste
                                day-ahead-prijzen, geen modelvoorspelling.
  public/data/stroomprijs.ics   agenda met het goedkoopste en duurste blok van
                                3 uur per dag en de uren met een negatieve prijs.
  public/data/display-v1.json   klein bestand (ca. 2 kB) voor het stroomdisplay; zie build_display.

Gebruik:
    python scripts/generate_ha_v2.py

Vereist: public/data/prices.json. Optioneel: forecast.json, config.json.
Testhaak: HA_REFDATE=YYYY-MM-DD forceert "vandaag" (zelfde als generate_ha.py).

Elk bestand wordt los geschreven: een fout in het ene houdt de andere niet
tegen. Het script eindigt altijd met exitcode 0 als prices.json leesbaar is,
zodat een fout hier nooit de rest van een workflow stopt.
"""

from __future__ import annotations

import json
import os
import sys
import traceback
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from belasting import eb_voor  # noqa: E402
from dagkalender import AMS, op_tijd  # noqa: E402
from generate_ha import (  # noqa: E402  (zelfde berekening als ha.json)
    CONFIG_FILE,
    DEFAULT_ENERGY_TAX,
    FORECAST_FILE,
    PRICES_FILE,
    SITE_URL,
    all_in_kwh,
    amsterdam_now,
    get_tax_params,
    hourly_only,
    load_json,
    market_kwh,
)

DATA_DIR = PRICES_FILE.parent
OUT_V2 = DATA_DIR / "ha-v2.json"
OUT_KWARTIER = DATA_DIR / "ha-kwartier.json"
OUT_TARIEF = DATA_DIR / "tarief-markt.json"
OUT_ICS = DATA_DIR / "stroomprijs.ics"
OUT_DISPLAY = DATA_DIR / "display-v1.json"

DOCS_URL = f"{SITE_URL}/home-assistant"

# Prijsniveau t.o.v. het gemiddelde van de afgelopen 7 dagen: dezelfde banden
# als de nu-kaart op de site (app.js, WEEK_BANDS).
WEEK_BANDS = {"very_cheap": 0.70, "cheap": 0.90, "pricey": 1.10, "very_pricey": 1.30}
MIN_WEEK_HOURS = 72          # minder historie: terugval op vaste drempels
MIN_WEEK_AVG = 0.05          # EUR/kWh; daaronder zegt een verhouding niets
BLOCK_HOURS = 3              # blokgrootte in de agenda
MAX_FORECAST_HOURS = 144     # zie build_v2: houdt 'forecast' onder 16 kB


def parse(ts: str) -> datetime:
    return datetime.fromisoformat(ts)


def iso(dt: datetime) -> str:
    return dt.replace(microsecond=0).isoformat()


def r4(x: float) -> float:
    return round(x, 4)


# ---------------------------------------------------------------- niveau

def week_average(prices: list[dict], today: str, tax: dict) -> float | None:
    """Gemiddelde all-in prijs over de 7 dagen vóór vandaag 00:00 (EUR/kWh)."""
    vals = [all_in_kwh(p["price"], tax, p["time"]) for p in prices
            if p["time"][:10] < today
            and (datetime.fromisoformat(today) - datetime.fromisoformat(p["time"][:10])).days <= 7]
    if len(vals) < MIN_WEEK_HOURS:
        return None
    avg = sum(vals) / len(vals)
    return round(avg, 5) if avg >= MIN_WEEK_AVG else None


def level_for(all_in: float, week_avg: float | None, thresholds_ct: dict) -> str:
    if all_in < 0:
        return "negative"
    if week_avg is not None:
        lim = {k: week_avg * v for k, v in WEEK_BANDS.items()}
    else:
        lim = {k: thresholds_ct.get(k, d) / 100.0 for k, d in
               (("very_cheap", 14), ("cheap", 22), ("pricey", 28), ("very_pricey", 38))}
    if all_in < lim["very_cheap"]:
        return "very_cheap"
    if all_in < lim["cheap"]:
        return "cheap"
    if all_in > lim["very_pricey"]:
        return "very_pricey"
    if all_in > lim["pricey"]:
        return "pricey"
    return "normal"


# ---------------------------------------------------------------- tarieven

def feed_in_for_year(supplier: dict, year: int) -> float | None:
    """Terugleveropslag voor een jaar; zelfde regel als tlVoor in salderen-model.js.

    > 0 is een vergoeding bovenop de marktprijs, < 0 zijn kosten. EUR/kWh, kosten incl. btw.
    """
    t = supplier.get("teruglevering")
    if not isinstance(t, dict):
        return None
    val = t.get("opslag_per_kwh")
    best = None
    for k in (t.get("per_jaar") or {}):
        if k.isdigit() and int(k) <= year and (best is None or int(k) > int(best)):
            best = k
    if best is not None and "opslag_per_kwh" in t["per_jaar"][best]:
        val = t["per_jaar"][best]["opslag_per_kwh"]
    return None if val is None else round(float(val), 5)


def build_tariffs(config: dict, tax: dict, year: int) -> dict:
    taxes = config.get("taxes", {})
    nxt = (taxes.get("per_jaar") or {}).get(str(year + 1))
    suppliers = []
    for s in config.get("suppliers", []):
        if s.get("id") == "custom":
            continue
        suppliers.append({
            "id": s.get("id"),
            "name": s.get("name"),
            "markup_per_kwh": round(float(s.get("markup_per_kwh", 0) or 0), 5),
            "fixed_per_month": round(float(s.get("fixed_per_month", 0) or 0), 2),
            "feed_in_per_kwh": {
                str(year): feed_in_for_year(s, year),
                str(year + 1): feed_in_for_year(s, year + 1),
            },
        })
    out = {
        "year": tax["year"],
        "energy_tax_per_kwh": tax["energy_tax_per_kwh"],
        "vat_factor": tax["vat_factor"],
        "next_year": None,
        "note": ("Bedragen in EUR/kWh (vast: EUR/maand), excl. btw. "
                 "Jouw prijs = (market + markup_per_kwh + energy_tax_per_kwh) x vat_factor. "
                 "feed_in_per_kwh: > 0 krijg je bovenop de marktprijs, < 0 betaal je per teruggeleverde kWh (incl. btw, niet nog eens x vat_factor)."),
        "suppliers": suppliers,
    }
    if isinstance(nxt, dict) and "energiebelasting_per_kwh" in nxt:
        out["next_year"] = {"year": year + 1,
                            "energy_tax_per_kwh": round(nxt["energiebelasting_per_kwh"], 5)}
    return out


# ---------------------------------------------------------------- bestanden

def write_json(path: Path, data) -> None:
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
        f.write("\n")


def build_v2(prices, prices_payload, forecast, config, tax, today, tomorrow, now) -> dict:
    thresholds = config.get("thresholds_ct_kwh_inclusive", {})
    week_avg = week_average(prices, today, tax)

    known = sorted((p for p in prices if p["time"][:10] in (today, tomorrow)),
                   key=op_tijd)
    day_ahead = []
    for p in known:
        ai = all_in_kwh(p["price"], tax, p["time"])
        day_ahead.append({
            "start": p["time"],
            "market": r4(market_kwh(p["price"])),
            "all_in": r4(ai),
            "level": level_for(ai, week_avg, thresholds),
        })
    last_known = parse(known[-1]["time"]) if known else None

    fc_hours = []
    fc_info = {"available": False}
    if forecast:
        for r in forecast.get("forecasts", []):
            t = parse(r["time"])
            if r["time"][:10] < today or (last_known and t <= last_known):
                continue
            pred = r.get("predicted")
            if pred is None:
                continue
            fc_hours.append({
                "start": r["time"],
                "market": r4(pred / 1000.0),
                "low": r4(r.get("lower", pred) / 1000.0),
                "high": r4(r.get("upper", pred) / 1000.0),
                "p_negative": round(float(r.get("P_negative", 0) or 0), 2),
            })
        # Maximaal 144 uur (6 dagen na de vaste prijzen): zo blijft het blok
        # altijd onder ~14 kB en past het in één Home Assistant-attribuut.
        fc_hours = fc_hours[:MAX_FORECAST_HOURS]
        fc_info = {
            "available": bool(fc_hours),
            "model_version": str(forecast.get("model_version", "")),
            "generated_at": forecast.get("generated_at"),
            "disclaimer": ("Modelvoorspelling met onzekerheid, geen vaste prijs. "
                           "low/high is de onzekerheidsband. Stuur apparaten op day_ahead; "
                           "gebruik forecast voor planning over meerdere dagen."),
        }

    return {
        "schema_version": 2,
        "generated": iso(now),
        "source": "stroomvoorspeller.nl",
        "docs": DOCS_URL,
        "license": "CC-BY 4.0",
        "price_unit": "EUR/kWh",
        "timezone": "Europe/Amsterdam",
        "price_types": {
            "market": "Kale EPEX day-ahead marktprijs, excl. belasting en leverancieropslag.",
            "all_in": ("Indicatieve consumentenprijs incl. btw: (market + gemiddelde "
                       "leverancieropslag + energiebelasting) x btw."),
            "level": ("Prijsniveau van all_in t.o.v. het gemiddelde van de 7 dagen voor vandaag: "
                      "negative, very_cheap (>30% eronder), cheap (10-30%), normal, "
                      "pricey (10-30% erboven), very_pricey (>30%)."),
        },
        "tax": tax,
        "week_average_all_in": week_avg,
        "day_ahead_until": iso(last_known + timedelta(hours=1)) if last_known else None,
        "day_ahead": day_ahead,
        "forecast_info": fc_info,
        "forecast": fc_hours,
        "tariffs": build_tariffs(config, tax, int(today[:4])),
    }


def quarters_for(prices_payload: dict, today: str, tomorrow: str) -> list[dict]:
    q = prices_payload.get("prices_15m") or []
    return sorted((p for p in q if p.get("time", "")[:10] in (today, tomorrow)),
                  key=op_tijd)


def tomorrow_resolution(qs: list[dict], tomorrow: str) -> str | None:
    """
    Wat er voor morgen in de kwartierlijst staat (sinds 6 dec 2026):
      "PT15M" -> elk uur heeft vier echte kwartieren (ENTSO-E)
      "PT60M" -> alleen hele uren: morgen kwam van een achtervang (EnergyZero /
                 energy-charts) en de echte kwartieren volgen later
      "mixed" -> een deel van de uren heeft kwartieren, de rest alleen het uur
      None    -> nog geen prijzen voor morgen
    """
    per_hour: dict[str, int] = {}
    for p in qs:
        t = p["time"]
        if t[:10] == tomorrow:
            per_hour[t[:13]] = per_hour.get(t[:13], 0) + 1
    if not per_hour:
        return None
    counts = set(per_hour.values())
    if counts == {4}:
        return "PT15M"
    if counts == {1}:
        return "PT60M"
    return "mixed"


def build_kwartier(prices_payload, tax, today, tomorrow, now) -> dict:
    qs = quarters_for(prices_payload, today, tomorrow)
    res = tomorrow_resolution(qs, tomorrow)
    return {
        "schema_version": 1,
        "generated": iso(now),
        "source": "stroomvoorspeller.nl",
        "docs": DOCS_URL,
        "license": "CC-BY 4.0",
        "price_unit": "EUR/kWh",
        "timezone": "Europe/Amsterdam",
        "available": bool(qs),
        # Bron en resolutie van morgen (sinds 6 dec 2026). tomorrow_source komt
        # uit prices.json: entsoe / energyzero / energy-charts, of null zonder morgen.
        # Alleen bij "entsoe" + "PT15M" zijn het de definitieve kwartierprijzen.
        "tomorrow_source": prices_payload.get("tomorrow_source") if res else None,
        "tomorrow_resolution": res,
        "tax": tax,
        "quarters": [{"start": p["time"], "market": r4(market_kwh(p["price"])),
                      "all_in": r4(all_in_kwh(p["price"], tax, p["time"]))} for p in qs],
    }


def build_tarief(prices, prices_payload, today, tomorrow) -> list[dict]:
    """
    evcc-formaat. Kwartieren waar bekend, anders hele uren.

    Heeft een uur alleen de uurprijs (morgen via de achtervang), dan geldt die voor
    alle vier de kwartieren. Anders zit er na elk eerste kwartier een gat van 45 minuten.
    """
    qs = quarters_for(prices_payload, today, tomorrow)
    if qs:
        step = timedelta(minutes=15)
        per_uur: dict[datetime, list[dict]] = {}
        for p in qs:
            uur = parse(p["time"]).astimezone(timezone.utc).replace(minute=0)
            per_uur.setdefault(uur, []).append(p)
        rows = []
        for ps in per_uur.values():
            if len(ps) == 1 and parse(ps[0]["time"]).minute == 0:
                s = parse(ps[0]["time"])
                rows += [{"time": iso(s + i * step), "price": ps[0]["price"]} for i in range(4)]
            else:
                rows += ps
    else:
        step = timedelta(hours=1)
        rows = sorted((p for p in prices if p["time"][:10] in (today, tomorrow)),
                      key=op_tijd)
    out = []
    for p in rows:
        s = parse(p["time"])
        out.append({"start": iso(s), "end": iso(s + step),
                    "value": round(p["price"] / 1000.0, 5)})
    return out


# ---------------------------------------------------------------- stroomdisplay

DISPLAY_FC_DAYS = 6


def e5(eur_kwh: float) -> int:
    """EUR/kWh als geheel aantal honderdduizendsten; 0,0916 wordt 9160."""
    return round(eur_kwh * 100_000)


def middernacht(dag: str) -> int:
    """Unix-tijd van 00:00 Nederlandse tijd."""
    d = date.fromisoformat(dag)
    return int(datetime(d.year, d.month, d.day, tzinfo=AMS).timestamp())


def dag_erna(dag: str, n: int = 1) -> str:
    return (date.fromisoformat(dag) + timedelta(days=n)).isoformat()


def display_dag(dag: str, uren: dict[int, float], kwartieren: dict[int, float], config: dict) -> dict | None:
    """Alle prijzen van een dag op volgorde, of None als er geen enkele is.

    Heeft geen enkel uur echte kwartieren (achtervang), dan staat er 1 prijs per uur.
    Heeft een deel ze wel, dan geldt de uurprijs voor de vier kwartieren van de overige
    uren. Een onbekende prijs is null, zodat de plaats in de lijst altijd de tijd aangeeft.
    """
    t0, eind = middernacht(dag), middernacht(dag_erna(dag))
    # Bij de achtervang staat het hele uur ook in de kwartierlijst; echt is :15, :30 of :45.
    echt = {t - t % 3600 for t in kwartieren if t0 <= t < eind and t % 3600}
    stap = 900 if echt else 3600

    def prijs(t):
        uur = t - t % 3600
        return kwartieren.get(t) if uur in echt else uren.get(uur)

    lijst = [prijs(t) for t in range(t0, eind, stap)]
    if all(p is None for p in lijst):
        return None
    return {"t0": t0, "step": stap,
            "tax": e5(eb_voor(config, dag, DEFAULT_ENERGY_TAX)),
            "p": [None if p is None else e5(p / 1000.0) for p in lijst]}


def display_suppliers(config: dict) -> list[list]:
    """[id, naam, opslag, minuten]; minuten is 15 of 60, en 0 als dat niet bekend is."""
    out = []
    for s in config.get("suppliers", []):
        if s.get("id") == "custom":
            continue
        status = ((s.get("kenmerken") or {}).get("kwartier") or {}).get("status")
        minuten = 60 if s.get("id") == "average" else {"ja": 15, "nee": 60}.get(status, 0)
        out.append([s["id"], s["name"], e5(float(s.get("markup_per_kwh", 0) or 0)), minuten])
    return out


def build_display(prices, prices_payload, forecast, config, tax, today, tomorrow, now) -> dict:
    """
    Bestand voor het stroomdisplay. Er hangen apparaten aan die zelden een update krijgen:
    velden mogen erbij komen, maar niet verdwijnen of van betekenis veranderen. Moet dat
    toch, maak dan display-v2.json ernaast.

    Bedragen zijn hele honderdduizendsten van een euro per kWh, excl. btw. Tijden zijn Unix-tijd.
    Prijs = (p + opslag + tax) x vat / 100.

      v, gen   versie en moment van aanmaken
      vat      btw-factor x 100
      week     gemiddelde marktprijs van de 7 dagen voor vandaag; null bij te weinig uren
      wtax     gemiddelde energiebelasting over diezelfde uren
      wmin     laagste uurprijs in die 7 dagen, inclusief energiebelasting; null als week null is
      wmax     hoogste uurprijs, idem
      days     vandaag en morgen: begintijd, stap in seconden, energiebelasting, marktprijzen
      fc       begintijd, verwachte gemiddelde marktprijs en energiebelasting, voor dagen zonder vaste prijzen
      sup      aanbieders, zie display_suppliers
    """
    uren = {int(parse(p["time"]).timestamp()): p["price"] for p in prices}
    kwartieren = {int(parse(p["time"]).timestamp()): p["price"]
                  for p in prices_payload.get("prices_15m") or []}
    days = [d for d in (display_dag(x, uren, kwartieren, config) for x in (today, tomorrow)) if d]
    bekend = {d["t0"] for d in days}

    begin = dag_erna(today, -7)
    week = [p for p in prices if begin <= p["time"][:10] < today]
    genoeg = len(week) >= MIN_WEEK_HOURS
    met_eb = [p["price"] / 1000.0 + eb_voor(config, p["time"], DEFAULT_ENERGY_TAX) for p in week]

    per_dag: dict[str, list[float]] = {}
    for r in (forecast or {}).get("forecasts", []):
        if r["time"][:10] > today and r.get("predicted") is not None:
            per_dag.setdefault(r["time"][:10], []).append(r["predicted"])
    fc = [[middernacht(d), e5(sum(v) / len(v) / 1000.0), e5(eb_voor(config, d, DEFAULT_ENERGY_TAX))] for d, v in sorted(per_dag.items())
          if len(v) >= 23 and middernacht(d) not in bekend]

    return {
        "v": 1,
        "gen": int(now.timestamp()),
        "vat": round(tax["vat_factor"] * 100),
        "week": e5(sum(p["price"] for p in week) / len(week) / 1000.0) if genoeg else None,
        "wtax": e5(sum(eb_voor(config, p["time"], DEFAULT_ENERGY_TAX) for p in week) / len(week)) if genoeg else None,
        "wmin": e5(min(met_eb)) if genoeg else None,
        "wmax": e5(max(met_eb)) if genoeg else None,
        "days": days,
        "fc": fc[:DISPLAY_FC_DAYS],
        "sup": display_suppliers(config),
    }


# ---------------------------------------------------------------- agenda

def ct(eur: float) -> str:
    return f"{eur * 100:.1f}".replace(".", ",")


def ics_escape(s: str) -> str:
    return s.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,").replace("\n", "\\n")


def ics_fold(line: str) -> str:
    """RFC 5545: regels langer dan 75 octets afbreken met CRLF + spatie."""
    out, cur = [], b""
    for ch in line:
        b = ch.encode("utf-8")
        if len(cur) + len(b) > (75 if not out else 74):
            out.append(cur.decode("utf-8"))
            cur = b""
        cur += b
    out.append(cur.decode("utf-8"))
    return "\r\n ".join(out)


def ics_time(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def runs(hours: list[dict], pred) -> list[list[dict]]:
    """Aaneengesloten reeksen uren waarvoor pred(uur) waar is."""
    out, cur = [], []
    for h in hours:
        if pred(h) and (not cur or parse(h["start"]) - parse(cur[-1]["start"]) == timedelta(hours=1)):
            cur.append(h)
        else:
            if cur:
                out.append(cur)
            cur = [h] if pred(h) else []
    if cur:
        out.append(cur)
    return out


def build_ics(day_ahead: list[dict], now: datetime) -> str:
    """day_ahead: uren met start/market/all_in (ook voorbije dagen, zodat een
    agenda-abonnement de afgelopen week blijft tonen)."""
    stamp = ics_time(now)
    events = []

    def event(uid, start, end, summary, desc):
        events.append("\r\n".join(ics_fold(x) for x in [
            "BEGIN:VEVENT",
            f"UID:{uid}@stroomvoorspeller.nl",
            f"DTSTAMP:{stamp}",
            f"DTSTART:{ics_time(start)}",
            f"DTEND:{ics_time(end)}",
            f"SUMMARY:{ics_escape(summary)}",
            f"DESCRIPTION:{ics_escape(desc)}",
            f"URL:{SITE_URL}/",
            "TRANSP:TRANSPARENT",
            "END:VEVENT",
        ]))

    by_date: dict[str, list[dict]] = {}
    for h in day_ahead:
        by_date.setdefault(h["start"][:10], []).append(h)

    for date, hours in sorted(by_date.items()):
        if len(hours) < BLOCK_HOURS:
            continue
        blocks = []
        for i in range(len(hours) - BLOCK_HOURS + 1):
            b = hours[i:i + BLOCK_HOURS]
            if parse(b[-1]["start"]) - parse(b[0]["start"]) != timedelta(hours=BLOCK_HOURS - 1):
                continue
            blocks.append((sum(x["all_in"] for x in b) / BLOCK_HOURS, b))
        if blocks:
            for kind, (avg, b) in (("goedkoop", min(blocks, key=lambda x: x[0])),
                                   ("duur", max(blocks, key=lambda x: x[0]))):
                start = parse(b[0]["start"])
                titel = (f"Goedkoopste {BLOCK_HOURS} uur stroom ({ct(avg)} ct/kWh)" if kind == "goedkoop"
                         else f"Duurste {BLOCK_HOURS} uur stroom ({ct(avg)} ct/kWh)")
                event(f"{date}-{kind}", start, start + timedelta(hours=BLOCK_HOURS), titel,
                      "Gemiddelde prijs incl. belasting en een gemiddelde leverancieropslag. "
                      f"Alle uurprijzen: {SITE_URL}/")
        for i, run in enumerate(runs(hours, lambda h: h["market"] < 0)):
            start = parse(run[0]["start"])
            gratis = all(h["all_in"] < 0 for h in run)
            titel = "Stroom gratis (prijs onder nul)" if gratis else "Beursprijs onder nul"
            laagste = min(h["market"] for h in run)
            event(f"{date}-negatief-{run[0]['start'][11:13]}", start,
                  start + timedelta(hours=len(run)), titel,
                  f"Laagste beursprijs {ct(laagste)} ct/kWh (zonder belasting). "
                  "Met zonnepanelen en een dynamisch contract betaal je dan voor teruglevering.")

    head = "\r\n".join([
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//stroomvoorspeller.nl//stroomprijs//NL",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        "X-WR-CALNAME:Stroomprijs (stroomvoorspeller.nl)",
        "X-WR-TIMEZONE:Europe/Amsterdam",
        "REFRESH-INTERVAL;VALUE=DURATION:PT2H",
        "X-PUBLISHED-TTL:PT2H",
    ])
    return "\r\n".join([head] + events + ["END:VCALENDAR"]) + "\r\n"


# ---------------------------------------------------------------- main

def attempt(name, fn) -> bool:
    try:
        fn()
        print(f"[ok] {name}", flush=True)
        return True
    except Exception:
        print(f"[warn] {name} overgeslagen:\n{traceback.format_exc()}", flush=True)
        return False


def main() -> int:
    if not PRICES_FILE.exists():
        print(f"[error] {PRICES_FILE} niet gevonden.", flush=True)
        return 1
    prices_payload = load_json(PRICES_FILE)
    prices = hourly_only(prices_payload.get("prices", []))
    if not prices:
        print("[warn] geen uurprijzen, niets geschreven.", flush=True)
        return 0

    config = load_json(CONFIG_FILE) if CONFIG_FILE.exists() else {}
    tax = get_tax_params(config)
    forecast = None
    if FORECAST_FILE.exists():
        try:
            forecast = load_json(FORECAST_FILE)
        except Exception as e:
            print(f"[warn] forecast.json onleesbaar: {e}", flush=True)

    now = amsterdam_now()
    ref = os.environ.get("HA_REFDATE")
    today = ref if ref else now.strftime("%Y-%m-%d")
    tomorrow = (datetime.fromisoformat(today) + timedelta(days=1)).strftime("%Y-%m-%d")

    v2 = {}

    def do_v2():
        v2.update(build_v2(prices, prices_payload, forecast, config, tax, today, tomorrow, now))
        write_json(OUT_V2, v2)

    attempt("ha-v2.json", do_v2)
    attempt("ha-kwartier.json",
            lambda: write_json(OUT_KWARTIER, build_kwartier(prices_payload, tax, today, tomorrow, now)))
    attempt("tarief-markt.json",
            lambda: write_json(OUT_TARIEF, build_tarief(prices, prices_payload, today, tomorrow)))
    def do_ics():
        first = (datetime.fromisoformat(today) - timedelta(days=7)).strftime("%Y-%m-%d")
        hours = [{"start": p["time"], "market": market_kwh(p["price"]),
                  "all_in": all_in_kwh(p["price"], tax, p["time"])}
                 for p in sorted(prices, key=op_tijd)
                 if first <= p["time"][:10] <= tomorrow]
        with open(OUT_ICS, "w", encoding="utf-8", newline="") as f:
            f.write(build_ics(hours, now))
    attempt("stroomprijs.ics", do_ics)
    attempt("display-v1.json",
            lambda: write_json(OUT_DISPLAY, build_display(prices, prices_payload, forecast, config,
                                                          tax, today, tomorrow, now)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
