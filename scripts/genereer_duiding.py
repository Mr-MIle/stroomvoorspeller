#!/usr/bin/env python3
"""
genereer_duiding.py — automatische prijsduiding voor stroomvoorspeller.nl.

Filosofie (zelfde als forecast.py / event_plausibility.py):
- Deterministisch en herleidbaar. Geen ML, geen verzonnen cijfers.
- De FEITEN komen uit data (werkelijke prijzen + de factor-attributie die het
  forecast-model al per uur schrijft). De TAAL komt los daarvan tot stand.
- Wat niet in het skelet staat, mag niet in de tekst belanden.

Pijplijn:
    prijzen (+ optioneel forecast-factoren)
        -> bouw_skelet()     # de feiten (technisch, voor controle/anomalie)
        -> bouw_publiek()    # de B2-tekst die de bezoeker leest (duiding.json)

Twee databronnen voor de drivers, in volgorde van voorkeur:
  1. forecast.json `factors` (zon/wind/temp/gas/uurpatroon) — exact, uit het model.
     In productie draait dit script ná run_forecast.py en kan het die factoren lezen.
  2. Geen factoren beschikbaar -> "prijs-modus": de driver wordt afgeleid uit de
     vorm van de prijscurve zelf (middagdal = zon, avondpiek = wegvallende zon)
     plus het deterministische uurpatroon. Duidelijk gelabeld als afleiding.

Belasting/all-in volgt de site-conventie (ha.json):
    all_in = (markt[EUR/kWh] + energiebelasting + gem. opslag) * btw
en de regel: "gratis" alleen als all_in < 0; anders "markt negatief".

Gebruik:
    genereer_duiding.py --prod [ha.json] [duiding.json]    # productie
    genereer_duiding.py <prijzen.json> [--datum YYYY-MM-DD] # backtest
"""

from __future__ import annotations

import json
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from belasting import eb_voor  # noqa: E402

# ---------------------------------------------------------------------------
# Belastingconfig — terugval voor de backtest. In productie leest _prod_uit_ha() de
# opbouw per dag uit ha.json, zodat 1 januari al op 31 december klopt.
# ---------------------------------------------------------------------------
ENERGY_TAX = 0.0916      # EUR/kWh
AVG_MARKUP = 0.0170      # EUR/kWh
VAT = 1.21

WEEKDAGEN_NL = ["maandag", "dinsdag", "woensdag", "donderdag",
                "vrijdag", "zaterdag", "zondag"]

# NL-feestdagen 2026 (minimaal; vul aan indien nodig).
NL_FEESTDAGEN_2026 = {
    "2026-01-01", "2026-04-05", "2026-04-06", "2026-04-27",
    "2026-05-14", "2026-05-24", "2026-05-25", "2026-12-25", "2026-12-26",
}

# Drempels voor anomalie-detectie (de "event_plausibility"-gedachte).
ANOM_PIEK_FACTOR = 3.0   # piek > 3x het dagmidden -> mogelijk extra oorzaak
ANOM_PIEK_ABS = 300.0    # of piek > 300 EUR/MWh absoluut

# Norm op de hele site: de prijs t.o.v. het gemiddelde van de afgelopen 7 dagen. Zelfde
# banden als WEEK_BANDS in app.js, morgen.js en generate_ha_v2.py, anders spreken de
# blokken op /morgen elkaar tegen. Zonder bruikbare week gelden de vaste grenzen (ct/kWh).
WEEK_BANDS = {"veel_goedkoper": 0.70, "goedkoop": 0.90, "duur": 1.10, "veel_duurder": 1.30}
VASTE_GRENZEN = {"veel_goedkoper": 14.0, "goedkoop": 22.0, "duur": 28.0, "veel_duurder": 38.0}
MIN_WEEK_UREN = 72
MIN_WEEK_GEM = 5.0       # ct/kWh; daaronder zegt een verhouding niets
EXTREEM_MIN = 38.0       # onder dit bedrag noemen we een piek nooit extreem

BRONNEN = {
    "prijs": "ENTSO-E day-ahead (EPEX NL) — https://transparency.entsoe.eu",
    "weer": "Open-Meteo De Bilt (zon/wind/temp) — https://open-meteo.com",
    "gas": "TTF front-month — ICE / Yahoo Finance TTF=F",
    "outages": "ENTSO-E Transparency, Unavailability of Production Units",
}


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
def all_in(market_mwh: float) -> float:
    """Kale marktprijs (EUR/MWh) -> indicatieve all-in consumentenprijs (EUR/kWh)."""
    return (market_mwh / 1000.0 + ENERGY_TAX + AVG_MARKUP) * VAT


def is_feestdag(d: str) -> bool:
    return d in NL_FEESTDAGEN_2026


def daytype(dt: datetime, d: str) -> str:
    if is_feestdag(d):
        return "feestdag"
    return "weekend" if dt.weekday() >= 5 else "werkdag"


def _is_zomer(month: int) -> bool:
    return 4 <= month <= 9


def median(xs: list) -> float:
    s = sorted(xs)
    n = len(s)
    if n == 0:
        return 0.0
    mid = n // 2
    return s[mid] if n % 2 else (s[mid - 1] + s[mid]) / 2


def _runs(hours: list) -> list:
    """Groepeer een gesorteerde lijst uren in aaneengesloten blokken (start, eind)."""
    if not hours:
        return []
    hours = sorted(hours)
    blocks = []
    start = prev = hours[0]
    for h in hours[1:]:
        if h == prev + 1:
            prev = h
        else:
            blocks.append((start, prev))
            start = prev = h
    blocks.append((start, prev))
    return blocks


def fmt_uur(h: int) -> str:
    return f"{h:02d}:00"


def fmt_window(a: int, b: int) -> str:
    return f"{a:02d}-{(b + 1) % 24:02d}u" if a != b else f"{a:02d}-{(a + 1) % 24:02d}u"


# ---------------------------------------------------------------------------
# Kern: bouw het feiten-skelet voor één dag (technisch)
# ---------------------------------------------------------------------------
def bouw_skelet(date: str, prices: list, factors_per_hour: list | None = None) -> dict:
    """
    date:   'YYYY-MM-DD'
    prices: 24 (of 23) waarden EUR/MWh; None voor een ontbrekend uur.
    factors_per_hour: optioneel, de `factors`-array per uur uit forecast.json.
    """
    dt = datetime.fromisoformat(date)
    dtype = daytype(dt, date)

    pairs = [(h, p) for h, p in enumerate(prices) if p is not None]
    vals = [p for _, p in pairs]
    missing = [h for h, p in enumerate(prices) if p is None]

    day_avg = sum(vals) / len(vals)
    day_med = median(vals)
    min_h, min_p = min(pairs, key=lambda x: x[1])
    max_h, max_p = max(pairs, key=lambda x: x[1])

    neg_hours = [h for h, p in pairs if p < 0]
    allin_neg = [h for h, p in pairs if all_in(p) < 0]

    # Daluren (zonnedal): aaneengesloten goedkoopste blok midden op de dag.
    dal_drempel = min(0.25 * day_med, 5.0)
    dal_hours = [h for h, p in pairs if p <= dal_drempel]
    dal_block = next((b for b in _runs(dal_hours) if b[0] <= min_h <= b[1]), None)

    # Piekblok: aaneengesloten duurste blok rond het dagmaximum.
    piek_drempel = 0.80 * max_p
    piek_hours = [h for h, p in pairs if p >= piek_drempel]
    piek_block = next((b for b in _runs(piek_hours) if b[0] <= max_h <= b[1]), None)

    windows = []
    if dal_block:
        a, b = dal_block
        drivers = ["zon"] if any(9 <= h <= 17 for h in range(a, b + 1)) else ["lage vraag"]
        mag = "diep negatief" if min_p < 0 else ("rond nul" if min_p < 5 else "laag")
        windows.append({
            "kind": "dal", "window": fmt_window(a, b),
            "extreme_hour": fmt_uur(min_h), "extreme_market": round(min_p, 2),
            "extreme_all_in": round(all_in(min_p), 4), "magnitude": mag, "drivers": drivers,
        })

    if any(6 <= h <= 8 for h, p in pairs):
        om_h, om_p = max([(h, p) for h, p in pairs if 6 <= h <= 8], key=lambda x: x[1])
        if om_p >= 0.92 * day_med and not (piek_block and piek_block[0] <= om_h <= piek_block[1]):
            windows.append({
                "kind": "ochtendpiek", "window": "06-09u",
                "extreme_hour": fmt_uur(om_h), "extreme_market": round(om_p, 2),
                "extreme_all_in": round(all_in(om_p), 4), "magnitude": "verhoogd",
                "drivers": ["ochtendvraag", "weinig zon"],
            })

    if piek_block:
        a, b = piek_block
        in_avond = any(17 <= h <= 22 for h in range(a, b + 1))
        ratio = max_p / day_med if day_med else 0
        drivers = []
        if in_avond:
            drivers += ["wegvallende zon", "avondvraag"]
            if ratio >= ANOM_PIEK_FACTOR or max_p >= ANOM_PIEK_ABS:
                drivers.append("krappe marge / lage wind")
        else:
            drivers.append("hoge vraag")
        windows.append({
            "kind": "piek", "window": fmt_window(a, b),
            "extreme_hour": fmt_uur(max_h), "extreme_market": round(max_p, 2),
            "extreme_all_in": round(all_in(max_p), 4),
            "magnitude": "extreem" if (ratio >= ANOM_PIEK_FACTOR or max_p >= ANOM_PIEK_ABS) else "verhoogd",
            "drivers": drivers, "ratio_vs_midden": round(ratio, 2),
        })

    anomalie = {"flag": False, "reden": "", "bronnen": []}
    ratio = max_p / day_med if day_med else 0
    if ratio >= ANOM_PIEK_FACTOR or max_p >= ANOM_PIEK_ABS:
        anomalie = {
            "flag": True,
            "reden": (f"avondpiek {max_p:.0f} EUR/MWh is {ratio:.1f}x het dagmidden "
                      f"({day_med:.0f}); structureel patroon verklaart de hoogte niet "
                      f"volledig — check externe oorzaak (lage wind, onbeschikbare centrale)"),
            "bronnen": [BRONNEN["outages"], BRONNEN["weer"]],
        }

    if neg_hours:
        neg_label = "all-in negatief (gratis)" if allin_neg else "markt negatief, all-in nog positief"
    else:
        neg_label = "geen negatieve uren"

    return {
        "date": date, "weekdag": WEEKDAGEN_NL[dt.weekday()], "daytype": dtype,
        "n_uren": len(vals), "ontbrekende_uren": [fmt_uur(h) for h in missing],
        "dag": {
            "gem_markt": round(day_avg, 2), "midden_markt": round(day_med, 2),
            "gem_all_in": round(all_in(day_avg), 4),
            "goedkoopste": {"uur": fmt_uur(min_h), "markt": round(min_p, 2), "all_in": round(all_in(min_p), 4)},
            "duurste": {"uur": fmt_uur(max_h), "markt": round(max_p, 2), "all_in": round(all_in(max_p), 4)},
            "spreiding": round(max_p - min_p, 2),
        },
        "negatief": {"aantal": len(neg_hours), "uren": [fmt_uur(h) for h in neg_hours], "label": neg_label},
        "vensters": windows, "anomalie": anomalie,
        "bronnen": [BRONNEN["prijs"], BRONNEN["weer"], BRONNEN["gas"]],
        "weer_modus": "model-factoren" if factors_per_hour else "afgeleid-uit-prijs",
    }


# ---------------------------------------------------------------------------
# Publieke duiding (B2-taal, cent/kWh, geen vaktermen) — dit leest de bezoeker
# ---------------------------------------------------------------------------
# Regels: maximaal B2. Geen "mediaan", "marktprijs", "EUR/MWh", "factor",
# "anomalie". Bedragen in hele centen per kWh. Concreet, kort, to the point.

def ct_kwh(market_mwh: float) -> float:
    """Kale marktprijs (EUR/MWh) -> all-in cent per kWh (wat de bezoeker betaalt)."""
    return all_in(market_mwh) * 100.0


def grenzen_voor(week_gem: float | None) -> dict:
    """Grenzen in ct/kWh all-in; week_gem None = terugval op de vaste grenzen."""
    if week_gem is None or week_gem < MIN_WEEK_GEM:
        return VASTE_GRENZEN
    return {k: week_gem * f for k, f in WEEK_BANDS.items()}


def week_gemiddelde(cents: list) -> float | None:
    """Gemiddelde all-in prijs (ct/kWh) van de afgelopen 7 dagen, of None."""
    if len(cents) < MIN_WEEK_UREN:
        return None
    gem = sum(cents) / len(cents)
    return gem if gem >= MIN_WEEK_GEM else None


def _niveau_klasse(ct: float, g: dict) -> str:
    if ct < g["goedkoop"]:
        return "goedkoop"
    if ct <= g["duur"]:
        return "normaal"
    return "duur"


def _duurste_blok(cents: dict, uren: int = 3) -> tuple:
    """Begin- en einduur van het duurste blok waar het duurste uur in valt, bv. (17, 20)."""
    top = max(cents, key=cents.get)
    starts = [h for h in range(top - uren + 1, top + 1)
              if all(h + k in cents for k in range(uren))]
    if not starts:
        return top, top + 1
    s = max(starts, key=lambda h: sum(cents[h + k] for k in range(uren)))
    return s, s + uren


def _weer_uit_rijen(rows: list) -> dict:
    """Leidt zon- en temperatuursignaal af uit de weerswaarden in forecast.json.

    Vanaf model 4.0 staan de factoren 'zon' en 'temperatuur' niet meer in de
    puntensom (ze dubbelden met een baseline die al per uur werkt), en dus ook
    niet meer in de factorlijst. De weerswaarden zelf staan er nog wel: per uur
    `sw_ratio_daily` (straling gedeeld door de seizoensnorm) en `temp_c`.
    """
    out = {}
    zon = [r.get("sw_ratio_daily") for r in rows if r.get("sw_ratio_daily") is not None]
    if zon:
        ratio = median(zon)
        if ratio < 0.50:
            punten, tekst = 3, f"bewolkt ({ratio * 100:.0f}% van seizoen)"
        elif ratio < 0.80:
            punten, tekst = 1, f"iets minder zon ({ratio * 100:.0f}%)"
        elif ratio <= 1.20:
            punten, tekst = 0, f"normaal ({ratio * 100:.0f}%)"
        elif ratio <= 1.50:
            punten, tekst = -1, f"zonnig ({ratio * 100:.0f}%)"
        elif ratio <= 2.00:
            punten, tekst = -3, f"heel zonnig ({ratio * 100:.0f}%)"
        else:
            punten, tekst = -5, f"extreem zonnig ({ratio * 100:.0f}%)"
        out["zon"] = {"points": punten, "reason": tekst, "waarde": round(ratio * 100)}
    temps = [r.get("temp_c") for r in rows if r.get("temp_c") is not None]
    if temps:
        t = median(temps)
        if t < 0:
            punten, tekst = 2, f"vorst ({t:.1f}°C)"
        elif t < 10:
            punten, tekst = 1, f"koud ({t:.1f}°C)"
        elif t < 18:
            punten, tekst = 0, f"mild ({t:.1f}°C)"
        elif t <= 26:
            punten, tekst = -1, f"lekker ({t:.1f}°C)"
        else:
            punten, tekst = 0, f"warm ({t:.1f}°C)"
        out["temperatuur"] = {"points": punten, "reason": tekst, "waarde": round(t, 1)}
    return out


def lees_factoren(forecast_path: str, date: str) -> dict | None:
    """
    Leest de gemeten weersfactoren voor één dag uit forecast.json.

    Het forecast-model schrijft per uur een `factors`-lijst met o.a.
    zon/wind/gas/temperatuur; die zijn per dag constant. We pakken het
    mediane puntenaantal en een representatieve reden, en halen de waarde
    (m/s, %, °C) uit de tekst tussen haakjes, bv. "zwakke wind (5.1 m/s)".

    Geeft None als forecast.json ontbreekt of de datum er niet in staat —
    dan valt de duiding terug op afleiding uit de prijsvorm.
    """
    try:
        fc = json.loads(Path(forecast_path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    rows = [f for f in fc.get("forecasts", []) if str(f.get("time", "")).startswith(date)]
    if not rows:
        return None
    out = {}
    # v4: zon en temperatuur tellen niet meer mee als factor en staan dus niet
    # meer in forecast.json. De duiding gebruikt ze wel om de dag uit te leggen,
    # dus leiden we ze af uit de weerswaarden die per uur al in het bestand staan
    # (sw_ratio_daily en temp_c), met dezelfde drempels als het model gebruikte.
    afgeleid = _weer_uit_rijen(rows)
    for naam in ("zon", "wind", "gas", "temperatuur"):
        punten, reason, eur = [], "", []
        for r in rows:
            for f in r.get("factors", []):
                if f.get("name") == naam:
                    punten.append(f.get("points", 0))
                    reason = f.get("reason", "") or reason
                    if isinstance(f.get("eur"), (int, float)):
                        eur.append(f["eur"])
        # v5: zon en temperatuur verschillen per uur (zon is 's nachts 0), dus de
        # mediaan zegt weinig. Voor die twee blijft de afleiding uit het weer leidend.
        if naam in ("zon", "temperatuur") and naam in afgeleid:
            out[naam] = afgeleid[naam]
            continue
        if not punten:
            if naam in afgeleid:
                out[naam] = afgeleid[naam]
            continue
        if eur:
            # v5 geeft bijdragen in EUR/MWh; vertaal naar de puntenschaal van v4 waar
            # de teksten hieronder op gebouwd zijn.
            ct = median(eur) / 10.0
            if naam == "wind":
                pts = 3 if ct >= 2 else 1 if ct >= 0.5 else -3 if ct <= -2 else -2 if ct <= -0.5 else 0
            else:
                pts = 2 if ct >= 1 else -2 if ct <= -1 else 0
            punten = [pts]
        m = re.search(r"\(([-\d.,]+)", reason)
        waarde = None
        if m:
            try:
                waarde = float(m.group(1).replace(",", "."))
            except ValueError:
                waarde = None
        out[naam] = {"points": round(median(punten)), "reason": reason, "waarde": waarde}
    return out or None


def _publieke_redenen(heeft_dal: bool, avond_piek: bool, anom: bool,
                      weer: dict | None) -> list:
    """Begrijpelijke 'waarom'-punten. Gebruikt gemeten weer als dat er is,
    anders een afleiding uit de prijsvorm."""
    redenen = []

    # --- Zon ---
    if weer and "zon" in weer:
        zp = weer["zon"]["points"]
        if zp < 0:
            redenen.append({"label": "Zon", "type": "laag", "tekst": "Veel zon overdag, dat drukt de prijs"})
        elif zp > 0:
            redenen.append({"label": "Zon", "type": "hoog", "tekst": "Weinig zon overdag, dat houdt de prijs hoog"})
        else:
            redenen.append({"label": "Zon", "type": "neutraal", "tekst": "Een normale hoeveelheid zon"})
    elif heeft_dal:
        redenen.append({"label": "Zon", "type": "laag", "tekst": "Overdag veel zon, dat maakt stroom goedkoop"})
    else:
        redenen.append({"label": "Zon", "type": "neutraal", "tekst": "Overdag geen duidelijk goedkoop moment door de zon"})

    # --- Wind (gemeten uit het model, anders voorzichtige afleiding) ---
    if weer and "wind" in weer:
        wp = weer["wind"]["points"]
        ms = weer["wind"]["waarde"]
        mss = f", rond {round(ms)} m/s" if ms is not None else ""
        if wp >= 3:
            redenen.append({"label": "Wind", "type": "hoog", "tekst": f"Bijna geen wind{mss}, dat houdt de prijs hoog"})
        elif wp > 0:
            redenen.append({"label": "Wind", "type": "hoog", "tekst": f"Weinig wind{mss}, dat houdt de prijs hoog"})
        elif wp == 0:
            redenen.append({"label": "Wind", "type": "neutraal", "tekst": f"Een normale wind{mss}"})
        elif wp == -2:
            redenen.append({"label": "Wind", "type": "laag", "tekst": f"Veel wind{mss}, dat drukt de prijs"})
        else:
            redenen.append({"label": "Wind", "type": "laag", "tekst": f"Harde wind{mss}, dat drukt de prijs flink"})
    elif anom:
        redenen.append({"label": "Wind", "type": "hoog", "tekst": "Waarschijnlijk weinig wind, dat houdt de prijs hoog"})

    # --- Vraag ---
    if avond_piek:
        redenen.append({"label": "Vraag", "type": "hoog", "tekst": "'s Avonds gebruikt het hele land veel stroom"})

    # --- Gas (alleen als het sterk meespeelt) ---
    if weer and "gas" in weer and abs(weer["gas"]["points"]) >= 2:
        gp = weer["gas"]["points"]
        if gp > 0:
            redenen.append({"label": "Gas", "type": "hoog", "tekst": "Gas is duur, dat tilt de hele prijs op"})
        else:
            redenen.append({"label": "Gas", "type": "laag", "tekst": "Gas is goedkoop, dat drukt de prijs"})

    return redenen


def bouw_publiek(date: str, prices: list, weer: dict | None = None,
                 week_gem: float | None = None) -> dict:
    """Bouwt de publieke duiding (B2) uit het feiten-skelet.

    weer: optioneel de gemeten weersfactoren uit lees_factoren(); als die er
    zijn, gebruikt de duiding de gemeten wind/zon in plaats van een afleiding.
    week_gem: gemiddelde all-in prijs van de afgelopen 7 dagen (ct/kWh).
    """
    s = bouw_skelet(date, prices, weer)
    dt = datetime.fromisoformat(date)

    cents = {h: ct_kwh(p) for h, p in enumerate(prices) if p is not None}
    gem = sum(cents.values()) / len(cents)
    goed_h = min(cents, key=cents.get)
    duur_h = max(cents, key=cents.get)
    goed, duur = cents[goed_h], cents[duur_h]
    g = grenzen_voor(week_gem)
    rel = g is not VASTE_GRENZEN
    goed_ct, duur_ct = round(goed), round(duur)
    goed_uur, duur_uur = fmt_uur(goed_h), fmt_uur(duur_h)
    spreiding = duur - goed

    # "Overdag" is 09:00-17:00. De mediaan van de hele dag telt de nacht mee.
    dag_uren = [v for h, v in cents.items() if 9 <= h <= 16]
    overdag = median(dag_uren or list(cents.values()))
    overdag_ct = round(overdag)
    overdag_klasse = _niveau_klasse(overdag, g)

    avond_piek = 17 <= duur_h <= 23
    # Alleen een dal als het goedkoopste uur echt overdag valt, niet om 04:00.
    heeft_dal = goed < g["veel_goedkoper"] and 9 <= goed_h <= 16
    # De verhouding piek/dagmidden slaat ook uit als het dagmidden rond nul ligt.
    # Extreem noemen we het pas als de bezoeker ook echt een extreme prijs betaalt.
    anom = s["anomalie"]["flag"] and duur > max(g["veel_duurder"], EXTREEM_MIN)
    niveau = _niveau_klasse(gem, g)

    # Kop (de conclusie, eerst).
    dan = " dan de afgelopen week" if rel else ""
    goedkoop, duurder = ("goedkoper", "duurder") if rel else ("goedkoop", "duur")
    if anom and avond_piek:
        begin = {"goedkoop": "goedkoop", "normaal": "normaal", "duur": "al duur"}[overdag_klasse]
        verbinding = "en" if overdag_klasse == "duur" else "maar"
        kop = f"Morgen overdag {begin}, {verbinding} in de avond extreem duur"
    elif heeft_dal and avond_piek and duur > g["duur"]:
        kop = "Morgen overdag heel goedkoop, in de avond juist duur"
    elif duur < g["goedkoop"]:
        kop = f"Morgen is stroom de hele dag {goedkoop}{dan}"
    elif niveau == "goedkoop":
        kop = f"Morgen is stroom gemiddeld {goedkoop}{dan}"
    elif niveau == "normaal":
        kop = ("Morgen is stroom ongeveer even duur als de afgelopen week" if rel
               else "Morgen liggen de stroomprijzen op een normaal niveau")
    elif goed > g["duur"]:
        kop = f"Morgen is stroom de hele dag {duurder}{dan}"
    else:
        kop = f"Morgen is stroom gemiddeld {duurder}{dan}"

    # Uitleg: korte zinnen met concrete centen, geen ratio-jargon.
    if heeft_dal and goed < 0:
        zinnen = [f"Overdag is stroom goedkoop. Rond {goed_uur} zakt de prijs zelfs onder nul, "
                  f"dan is stroom gratis."]
    elif heeft_dal:
        zinnen = [f"Overdag is stroom goedkoop, rond {goed_uur} maar {goed_ct} cent per kWh."]
    elif overdag_klasse == "normaal":
        zinnen = [f"Overdag betaal je rond {overdag_ct} cent per kWh"
                  + (", ongeveer het gemiddelde van de afgelopen week." if rel else ", een normale prijs.")]
    else:
        woord = goedkoop if overdag_klasse == "goedkoop" else duurder
        zinnen = [f"Overdag is stroom {woord}{dan}, rond {overdag_ct} cent per kWh."]

    stijging = duur - (goed if heeft_dal else overdag)
    if avond_piek and stijging >= 8:
        zinnen.append(f"In de avond loopt het hard op: {duur_ct} cent per kWh om {duur_uur}.")
    elif avond_piek and stijging >= 3:
        zinnen.append(f"In de avond wordt het duurder: {duur_ct} cent per kWh om {duur_uur}.")
    else:
        zinnen.append(f"Het duurste uur is om {duur_uur}, met {duur_ct} cent per kWh.")
    if anom:
        zinnen.append("Dat is uitzonderlijk hoog.")
    uitleg = " ".join(zinnen)

    waarschuwing = ""
    if anom and not avond_piek:
        waarschuwing = (f"De prijs om {duur_uur} is ongewoon hoog. Een oorzaak kan ik uit deze "
                        f"cijfers niet halen.")
    elif anom:
        wind = weer.get("wind") if weer else None
        if wind and wind["points"] > 0:
            ms = wind["waarde"]
            mss = f" (rond {round(ms)} m/s)" if ms is not None else ""
            waarschuwing = (f"De avondprijs is ongewoon hoog. Er staat weinig wind{mss} en de zon "
                            f"levert 's avonds niets meer, terwijl het hele land dan stroom gebruikt.")
        elif wind:
            waarschuwing = ("De avondprijs is ongewoon hoog. De wind is niet bijzonder laag, dus er "
                            "speelt waarschijnlijk iets anders mee, zoals een centrale die stilligt "
                            "of veel vraag in het buitenland.")
        else:
            waarschuwing = ("De avondprijs is ongewoon hoog. Dat komt waarschijnlijk doordat er "
                            "weinig wind staat en de zon 's avonds niets meer levert, terwijl het "
                            "hele land dan stroom gebruikt.")

    if spreiding < 3:
        tip = "De prijs verandert morgen weinig, dus het maakt niet veel uit wanneer je stroom gebruikt."
    else:
        van, tot = _duurste_blok(cents)
        if van <= goed_h < tot:          # goedkoopste uur grenst aan het duurste
            van, tot = duur_h, duur_h + 1
        tip = (f"Zet wasmachine, droger of vaatwasser het liefst rond {goed_uur} aan "
               f"en niet tussen {fmt_uur(van)} en {fmt_uur(tot % 24)}.")

    return {
        "datum": date,
        "weekdag": WEEKDAGEN_NL[dt.weekday()],
        "kop": kop,
        "uitleg": uitleg,
        "waarom": _publieke_redenen(heeft_dal, avond_piek, anom, weer),
        "weer_modus": s["weer_modus"],
        "waarschuwing": waarschuwing,
        "tip": tip,
        "niveau": "duur" if anom else niveau,
        "bron": "Gebaseerd op de officiële stroomprijzen voor morgen en het weer. "
                "Automatisch gemaakt, niet door iemand nagekeken.",
        "gegenereerd": datetime.now().strftime("%Y-%m-%dT%H:%M:%S"),
    }


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------
def _belasting_uit_ha(ha: dict) -> None:
    """Zet btw en vaste opslag zo dat all_in() gelijk is aan de all_in in ha.json.

    ha.json rekent elk uur al met de energiebelasting van het jaar waarin dat uur valt.
    """
    global ENERGY_TAX, AVG_MARKUP, VAT
    tax = ha.get("tax") or {}
    VAT = float(tax.get("vat_factor", VAT))
    AVG_MARKUP = float(tax.get("average_markup_per_kwh", AVG_MARKUP))
    uur = ha["tomorrow"]["hours"][0]
    if uur.get("all_in") is not None:
        ENERGY_TAX = uur["all_in"] / VAT - uur["market"] - AVG_MARKUP


def _week_uit_prijzen(prices_path: str) -> float | None:
    """Weekgemiddelde uit prices.json: de 7 dagen tot nu, zoals weekAverage() in app.js.

    Rekent met de energiebelasting van het jaar van elk uur (config.json ernaast).
    """
    try:
        rijen = json.loads(Path(prices_path).read_text(encoding="utf-8"))["prices"]
        config = json.loads(Path(prices_path).with_name("config.json").read_text(encoding="utf-8"))
    except (OSError, ValueError, KeyError):
        return None
    nu = datetime.now(timezone.utc)
    vanaf = nu - timedelta(days=7)
    return week_gemiddelde([
        (r["price"] / 1000.0 + eb_voor(config, r["time"], ENERGY_TAX) + AVG_MARKUP) * VAT * 100.0
        for r in rijen
        if r.get("price") is not None and vanaf <= datetime.fromisoformat(r["time"]) < nu
    ])


def _prod_uit_ha(ha_path: str, out_path: str, forecast_path: str,
                 prices_path: str = "public/data/prices.json") -> int:
    """
    Productiemodus. Leest public/data/ha.json (morgen-prijzen) en de gemeten
    weersfactoren uit public/data/forecast.json, en schrijft public/data/duiding.json
    met de publieke B2-duiding. Draait in de GitHub Actions-pijplijn, ná
    generate_ha.py én run_forecast.py (beide moeten vers zijn).

    ha.json levert `market` in EUR/kWh; de engine rekent in EUR/MWh (x1000).
    """
    ha = json.loads(Path(ha_path).read_text(encoding="utf-8"))
    morgen = ha.get("tomorrow") or {}
    if not morgen.get("available") or not morgen.get("hours"):
        print("[duiding] geen complete morgen-prijzen in ha.json — niets te doen.")
        return 0
    date = morgen["date"]
    _belasting_uit_ha(ha)
    prices = [None] * 24
    for h in morgen["hours"]:
        hour = datetime.fromisoformat(h["start"]).hour
        prices[hour] = h["market"] * 1000.0          # EUR/kWh -> EUR/MWh

    weer = lees_factoren(forecast_path, date)
    bron = "gemeten weer" if weer else "afgeleid uit de prijzen"

    week = _week_uit_prijzen(prices_path)
    publiek = bouw_publiek(date, prices, weer, week)
    Path(out_path).write_text(
        json.dumps(publiek, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[duiding] {out_path} geschreven voor {date} ({bron}): {publiek['kop']}")
    return 0


def main(argv: list) -> int:
    if "--prod" in argv:
        rest = [a for a in argv[2:] if not a.startswith("--")]
        ha = rest[0] if len(rest) > 0 else "public/data/ha.json"
        out = rest[1] if len(rest) > 1 else "public/data/duiding.json"
        forecast = rest[2] if len(rest) > 2 else "public/data/forecast.json"
        prijzen = rest[3] if len(rest) > 3 else "public/data/prices.json"
        return _prod_uit_ha(ha, out, forecast, prijzen)

    if len(argv) < 2:
        print("gebruik: genereer_duiding.py <prijzen.json> [--datum YYYY-MM-DD]\n"
              "         genereer_duiding.py --prod [ha.json] [duiding.json]", file=sys.stderr)
        return 2
    data = json.loads(Path(argv[1]).read_text(encoding="utf-8"))
    days = data["days"]
    only = argv[argv.index("--datum") + 1] if "--datum" in argv else None

    out_skelet, out_publiek = {}, {}
    for date in sorted(days):
        if only and date != only:
            continue
        out_skelet[date] = bouw_skelet(date, days[date])
        out_publiek[date] = bouw_publiek(date, days[date])

    Path("duiding_skelet.json").write_text(
        json.dumps(out_skelet, ensure_ascii=False, indent=2), encoding="utf-8")
    Path("duiding_publiek.json").write_text(
        json.dumps(out_publiek, ensure_ascii=False, indent=2), encoding="utf-8")

    for date, p in out_publiek.items():
        print(f"{date} {p['weekdag']:9s} | {p['kop']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
