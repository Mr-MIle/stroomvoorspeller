"""
model_v5.py — rekenkern van voorspellingsmodel v5 (alleen standaardbibliotheek).

Opbouw van één voorspeld uur:

    basis      = 0,5 x v4-baseline (28 dagen, zelfde uur)
               + 0,5 x profiel van de 5 meest vergelijkbare dagen (zon en wind)
                   uit de laatste 21 dagen
    correctie  = lineair model per uur van de dag op het verwachte weer:
                   wind NL+DE (100 m, 9 punten), zon (5 punten), temperatuur,
                   zaterdag/zondag, gasprijsverandering
    lineair    = basis + a(L) x correctie
    v5.1: voorspelling = 0,5 x lineair + 0,5 x patroonmodel
    v5.2: gas en schaarste in beide delen (zie hieronder)

v5.2 (10 nov 2026, 01-documenten/ab-gas-schaarste-uitkomst.md). Per uur een
"tekort": het deel van de vraag dat wind en zon naar schatting niet dekken (NL+DE,
grove vaste GW's). Bij tekort zet gas de prijs, met daarbovenop een opslag die
meeschaalt met het prijsniveau. Extra kenmerken in het lineaire model:
gaskostenverschil t.o.v. 28 dagen (2 x dTTF), datzelfde x tekort,
tekort x (gaskosten - basis) met gaskosten = 2,5 x TTF + 30 (CO2), en tekort,
tekort x basis, tekort x TTF. De bomen krijgen tekort en de gaskloof erbij.
Lab sep 2025 - nov 2026: 22,91 -> 22,56; duur gas + weinig wind/zon 38,8 -> 34,0.

L = aantal dagen tussen de laatst bekende prijsdag en de doeldag. a(L) loopt af van
1,0 (dag 1-2) naar 0,6 (dag 6+): verder vooruit is de weersverwachting minder
zeker, dus de correctie telt minder.

Het patroonmodel (v5.1) is een verzameling beslisbomen (LightGBM, doel: kleinste
absolute fout) op dezelfde weer- en prijsinvoer, maar dan als absolute waarden in
plaats van verschillen met de laatste 28 dagen, plus het gasprijsniveau en het
recente prijsniveau. Het vangt wat het lineaire model mist: harde wind bij een hoog
prijsniveau drukt de prijs veel sterker dan bij een laag niveau. De bomen worden in
pure Python doorlopen; alleen het schatten (refit) heeft lightgbm nodig.

De gewichten van het lineaire model komen uit public/data/model_v5.json, de bomen
uit data/model_v5_gbm.json. Beide schrijft refit_model_v5.py (wekelijks, GitHub
Actions) op alle data sinds februari 2024, met het weer zoals het op het moment van
voorspellen verwacht werd. Ontbreken de bomen, dan is de voorspelling het lineaire
model alleen (= v5.0).

Backtest juli 2024 - sept 2026 (01-documenten/ab-model-v5-uitkomst.md): MAE 25,2
(v4-baseline) -> 21,1 EUR/MWh; in het live-venster van v4 (20 aug - 1 okt 2026)
34,1 -> 28,1. v5.1 (01-documenten/ab-model-v5-1-uitkomst.md), jan 2025 - okt 2026:
21,0 -> 19,7.

v5.4 (27 nov 2026, 01-documenten/ab-fundamentmodel-uitkomst.md): een derde rekenmodel,
het fundamentmodel, telt voor een derde mee. Dat zijn beslisbomen op de absolute prijs
met alleen weer, gas, tekort en kalender, zonder enige prijsinformatie (zoals
EpexPredictor). Daardoor hangt het niet aan het niveau van de laatste weken en vangt
het een deel van de fouten van 5.3 op. Bomen in data/model_v5_fund.json, zelfde formaat.
Walk-forward jan 2025 - nov 2026, wekelijks herschat: 21,13 -> 20,65 EUR/MWh, beter in
19 van 23 maanden. Ontbreken de bomen, dan rekent 5.3 ongewijzigd.

v5.5 (7 dec 2026, 01-documenten/ab-buurlandweer-jeroen-uitkomst.md): het fundamentmodel
krijgt buurlandweer erbij: wind bij de Belgische windparken op zee, in Noord-Frankrijk,
West-Denemarken en Oost-Engeland, temperatuur in Parijs en Brussel en zon in
Parijs/Brussel (idee uit de weekvoorspelling van jeroen.nl). Ontbreekt dat weer, dan
rekent 5.3 zonder fundamentmodel. De band gebruikt per horizon een factor uit de eigen
live-fouten van de laatste 90 dagen (refit_model_v5.band_factors, opgeslagen in
model_v5.json); zonder factoren geldt de vaste schaal.
"""

from __future__ import annotations

import math
from datetime import date, timedelta
from typing import Optional

from forecast import dagtype, is_crossborder_feestdag
from weather_points import (WIND_POINTS, SOLAR_POINTS, TEMP_POINTS, BUREN_WIND,
                            capacity_factor)

MODEL_VERSION = "5.6"
MODEL_VERSION_NO_FUND = "5.3"          # versie als het fundamentmodel ontbreekt
MODEL_VERSION_LINEAR = "5.3-lineair"   # versie als het patroonmodel ontbreekt

# v5.6 (01-documenten/ab-aansluiting-uitkomst.md): zo lang werkt het verschil op het
# laatste bekende uur door in de voorspelling erna.
AANSLUITING_UREN = 48

REF_DAYS = 28            # referentievenster weer (zelfde lengte als de lange mediaan)
LONG_DAYS = 28           # lange mediaan van de v4-baseline
ANALOG_N = 5
ANALOG_BACK = 21
ANALOG_MIX = 0.5
RIDGE_LAMBDA = 30.0
ALPHA_BY_LEAD = {1: 1.0, 2: 1.0, 3: 0.9, 4: 0.8, 5: 0.7, 6: 0.6}
BAND_SCALE_BY_LEAD = {1: 0.80, 2: 0.85, 3: 0.90, 4: 0.95, 5: 1.0, 6: 1.0}
BAND_ABS = 17.0
BAND_REL = 0.25
DELTA_CLIP = 250.0       # EUR/MWh — vangnet tegen een kapot invoerbestand

FEATURES = [
    "wind_uur",        # windindex dit uur - gemiddelde laatste 28 dagen
    "wind_dag",        # windindex daggemiddelde - idem
    "zon_uur",         # instraling dit uur - gemiddelde zelfde uur laatste 28 dagen (W/m2)
    "temp_dag",        # daggemiddelde temperatuur - gemiddelde laatste 28 dagen
    "zaterdag",
    "zondag_feestdag",
    "gas",             # TTF nu / gemiddelde 30 dagen - 1
    "wind_uur_kw",     # kwadraat van wind_uur (wind werkt niet lineair)
    "stookgraad",      # max(0, 15 - temp) - zelfde voor de referentie
    # v5.2: gas en schaarste
    "gas_verschil",    # 2 x (TTF - gemiddelde TTF 28 dagen): gaskostenverschil in EUR/MWh stroom
    "gas_verschil_tekort",   # idem x tekort
    "tekort_gaskloof", # tekort x (gaskosten - basis)
    "tekort",          # deel van de vraag dat wind en zon niet dekken (0..1)
    "tekort_niveau",   # tekort x basis
    "tekort_ttf",      # tekort x TTF
]
GROUPS = [
    ("wind", [0, 1, 7]),
    ("zon", [2]),
    ("temperatuur", [3, 8]),
    ("dagtype", [4, 5]),
    ("gas", [6, 9, 10]),
    ("schaarste", [11, 12, 13, 14]),
]
N_BASE_FEATURES = 9      # kenmerken 0-8 bestaan sinds v5.0

# v5.2: tekort en gaskosten. Grove schatting voor NL+DE samen.
WIND_GW = 85.0           # opgesteld windvermogen
SOLAR_GW_PER_KWM2 = 104.0  # ~130 GW zon x 0,8 bij 1000 W/m2
DEMAND_GW = 70.0         # gemiddelde vraag (weekend x 0,85)
GAS_EFF_F = 2.5          # EUR/MWh stroom per EUR/MWh gas bij tekort (lager rendement)
CO2_EUR = 30.0           # ~0,37 t/MWh x ~80 EUR/t

# v5.3: gas-ankering. De basis schuift per uur mee met het verschil tussen de TTF en
# het 28-dagengemiddelde: GAS_ANCHOR x (TTF - TTF28) x (0,5 + tekort). Bij genoeg wind
# en zon 0,75 EUR/MWh stroom per EUR/MWh gas, bij volledig tekort 2,25.
# Lab: 01-documenten/ab-gas-ankering-uitkomst.md.
GAS_ANCHOR = 1.5

# v5.1: patroonmodel. Aandeel in de voorspelling en de invoer per uur, in deze volgorde.
GBM_MIX = 0.5
GBM_FEATURES = [
    "uur", "lead", "weekdag", "feestdag",
    "wind_uur", "wind_dag", "windsnelheid_uur", "zon_uur", "zon_dag",
    "temp_uur", "temp_dag", "stookgraad",
    "ttf",                 # laatste slotkoers TTF vóór dag k (EUR/MWh)
    "prijs_7d",            # gemiddelde prijs laatste 7 dagen t/m k
    "prijs_k_dag",         # gemiddelde prijs dag k
    "prijs_k_uur",         # prijs dag k, zelfde uur
    "b4", "analog", "basis",
    "ref_wind", "ref_zon_uur", "ref_temp",
    "tekort", "gaskloof", "tekort_gaskloof",   # v5.2; gaskloof = gaskosten - basis
]
# v5.4: fundamentmodel. Alleen de kenmerken van het patroonmodel zonder prijsinformatie,
# plus dag van het jaar en gaskosten. Aandeel in de eindvoorspelling.
FUND_MIX = 1 / 3
FUND_FROM_GBM = ["uur", "lead", "weekdag", "feestdag",
                 "wind_uur", "wind_dag", "windsnelheid_uur", "zon_uur", "zon_dag",
                 "temp_uur", "temp_dag", "stookgraad", "ttf", "tekort"]
# v5.5: buurlandweer erachter, in dezelfde volgorde als het lab (7 dec 2026).
BUREN_FEATURES = ["wind_be_zee", "wind_fr_noord", "wind_dk_west", "wind_uk_oost",
                  "wind_buren_dag", "temp_parijs_uur", "temp_parijs_dag", "temp_brussel_uur",
                  "zon_parijs_brussel_uur"]
FUND_FEATURES = (FUND_FROM_GBM + ["jaar_sin", "jaar_cos", "gaskosten", "tekort_gaskosten"]
                 + BUREN_FEATURES)
# v5.5: band. Factor per horizon = 80e percentiel van |fout| / (BAND_ABS + BAND_REL x |p|)
# over de live-voorspellingen van de laatste BAND_WINDOW_DAYS dagen, begrensd.
BAND_QUANTILE = 0.80
BAND_WINDOW_DAYS = 90
BAND_MIN_N = 240
BAND_FACTOR_MIN, BAND_FACTOR_MAX = 0.6, 2.5
# Instellingen van het schatten (refit_model_v5.py); backtest in het A/B-rapport.
GBM_PARAMS = dict(objective="l1", n_estimators=600, learning_rate=0.03, num_leaves=31,
                  min_child_samples=40, subsample=0.8, subsample_freq=1,
                  colsample_bytree=0.8, random_state=1, deterministic=True, n_jobs=1)


# ---------------------------------------------------------------------------
# Hulpjes
# ---------------------------------------------------------------------------

def _median(xs):
    s = sorted(xs)
    n = len(s)
    if n == 0:
        return None
    m = n // 2
    return s[m] if n % 2 else (s[m - 1] + s[m]) / 2


def _pstd(xs):
    m = sum(xs) / len(xs)
    return math.sqrt(sum((x - m) ** 2 for x in xs) / len(xs))


def is_weekendish(d: date) -> bool:
    return dagtype(_dt(d)) != "werkdag"


def _dt(d: date):
    from datetime import datetime
    return datetime(d.year, d.month, d.day, 12)


# ---------------------------------------------------------------------------
# Prijzen per dag
# ---------------------------------------------------------------------------

def prices_by_day(history: list[dict]) -> dict:
    """{date: [24 prijzen]} uit [{time, price}]; ontbrekende uren (zomertijd) gevuld."""
    from datetime import datetime
    out: dict = {}
    for e in history:
        try:
            t = datetime.fromisoformat(e["time"])
            v = float(e["price"])
        except (KeyError, ValueError, TypeError):
            continue
        row = out.setdefault(t.date(), [None] * 24)
        if row[t.hour] is None:
            row[t.hour] = v
    for d, row in out.items():
        known = [v for v in row if v is not None]
        if len(known) < 20:          # onvolledige dag: niet bijvullen, valt hieronder af
            continue
        for h in range(24):
            if row[h] is None:
                row[h] = row[h - 1] if h > 0 and row[h - 1] is not None else sum(known) / len(known)
    return {d: r for d, r in out.items() if all(v is not None for v in r)}


def baseline_v4(P: dict, k: date, target: date) -> Optional[list]:
    """
    v4-niveauschatter met historie t/m dag k (zelfde rekenregels als
    forecast._v4_parts, maar per dag in plaats van per uur — 24x sneller, en
    getest op gelijke uitkomst).
    """
    tt = dagtype(_dt(target))
    wk = tt in ("weekend", "feestdag")
    short_days = 14 if wk else 7

    def ok_day(d):
        return d in P and not (tt == "werkdag" and is_crossborder_feestdag(_dt(d)))

    short = [k - timedelta(j) for j in range(short_days)]
    short = [d for d in short if ok_day(d) and dagtype(_dt(d)) == tt]
    long_ = [k - timedelta(j) for j in range(LONG_DAYS)]
    long_ = [d for d in long_ if ok_day(d) and (dagtype(_dt(d)) in ("weekend", "feestdag")) == wk]

    def daymean(n):
        vals = [v for j in range(n) for v in P.get(k - timedelta(j), [])]
        return sum(vals) / len(vals) if vals else None

    rec, lon = daymean(7), daymean(28)
    ratio = 1.0
    if rec is not None and lon is not None and abs(lon) > 5:
        ratio = min(2.0, max(0.5, rec / lon))
    out = []
    for h in range(24):
        ms = _median([P[d][h] for d in short]) if short else None
        ml = _median([P[d][h] for d in long_]) if long_ else None
        if ms is None and ml is None:
            return None
        base = ml if ms is None else ms if ml is None else 0.25 * ms + 0.75 * ml
        out.append(base * ratio ** 0.25)
    return out


# ---------------------------------------------------------------------------
# Weer: indices per dag
# ---------------------------------------------------------------------------

def daily_indices(series: dict, var_wind: str, var_solar: str, var_temp: str) -> dict:
    """
    series = uitvoer van weather_points.fetch_point_series.
    Return {date: {"w": [24], "s": [24], "t": [24], "ws": [24]}} (alleen complete dagen).
    w = windindex (capaciteitsfactor 0..1), ws = gemiddelde windsnelheid op 100 m (m/s),
    s = instraling (W/m2), t = temperatuur (graden C); alles gewogen over de punten.
    v5.5: staat de groep "buren" in series, dan krijgt een dag ook "b": 24 rijen met
    de buurlandkenmerken (BUREN_FEATURES), alleen als die dag compleet is.
    """
    from datetime import datetime
    times = series.get("time") or []
    groups = [("w", "wind", var_wind, WIND_POINTS, capacity_factor),
              ("s", "solar", var_solar, SOLAR_POINTS, None),
              ("t", "temp", var_temp, TEMP_POINTS, None),
              ("ws", "wind", var_wind, WIND_POINTS, None)]
    bur = series.get("buren") or {}
    bur_raw: dict = {}                   # date -> {(var, punt): [24]}
    bur_keys = ([(var_wind, p) for p in BUREN_WIND]
                + [(var_temp, "fr_parijs"), (var_temp, "be_midden"),
                   (var_solar, "fr_parijs"), (var_solar, "be_midden")])
    out: dict = {}
    seen = set()
    for i, ts in enumerate(times):
        t = datetime.fromisoformat(ts)
        key = (t.date(), t.hour)
        if key in seen:
            continue
        seen.add(key)
        if bur:
            brec = bur_raw.setdefault(t.date(), {bk: [None] * 24 for bk in bur_keys})
            for var, pt in bur_keys:
                arr = (bur.get(var) or {}).get(pt) or []
                if i < len(arr) and arr[i] is not None:
                    brec[(var, pt)][t.hour] = float(arr[i])
        rec = out.setdefault(t.date(), {k_: [None] * 24 for k_ in ("w", "s", "t", "ws")})
        for short, g, var, pts, tf in groups:
            by_pt = (series.get(g) or {}).get(var) or {}
            num = den = 0.0
            for name, _la, _lo, wgt in pts:
                arr = by_pt.get(name) or []
                if i >= len(arr) or arr[i] is None:
                    continue
                v = float(arr[i])
                if tf is not None:
                    v = tf(v)
                num += wgt * v
                den += wgt
            rec[short][t.hour] = num / den if den > 0 else None
    for d, rec in out.items():           # zomertijd-gat dichten
        for key in ("w", "s", "t", "ws"):
            row = rec[key]
            for h in range(24):
                if row[h] is None and h > 0 and row[h - 1] is not None:
                    row[h] = row[h - 1]
    for d, brec in bur_raw.items():
        for row in brec.values():
            for h in range(1, 24):
                if row[h] is None and row[h - 1] is not None:
                    row[h] = row[h - 1]
        if d in out and all(v is not None for row in brec.values() for v in row):
            out[d]["b"] = buren_rows(brec, var_wind, var_temp, var_solar)
    return {d: r for d, r in out.items()
            if all(v is not None for key in ("w", "s", "t", "ws") for v in r[key])}


def buren_rows(brec: dict, var_wind: str, var_temp: str, var_solar: str) -> list:
    """24 rijen BUREN_FEATURES uit de ruwe puntwaarden van één dag."""
    cf = {p: [capacity_factor(v) for v in brec[(var_wind, p)]] for p in BUREN_WIND}
    cf_uur = [sum(cf[p][h] for p in BUREN_WIND) / len(BUREN_WIND) for h in range(24)]
    cf_dag = sum(cf_uur) / 24
    t_fr, t_be = brec[(var_temp, "fr_parijs")], brec[(var_temp, "be_midden")]
    t_fr_dag = sum(t_fr) / 24
    s_fr, s_be = brec[(var_solar, "fr_parijs")], brec[(var_solar, "be_midden")]
    return [[cf["be_zee"][h], cf["fr_noord"][h], cf["dk_west"][h], cf["uk_oost"][h],
             cf_dag, t_fr[h], t_fr_dag, t_be[h], (s_fr[h] + s_be[h]) / 2]
            for h in range(24)]


def reference(obs: dict, k: date) -> Optional[dict]:
    """Gemiddeld weer over de 28 dagen t/m k (waargenomen = verwachting met lead 0)."""
    ds = [k - timedelta(j) for j in range(REF_DAYS)]
    ds = [d for d in ds if d in obs]
    if len(ds) < REF_DAYS // 2:
        return None
    w = [v for d in ds for v in obs[d]["w"]]
    t = [v for d in ds for v in obs[d]["t"]]
    ws = [v for d in ds for v in obs[d].get("ws", [])]
    s = [sum(obs[d]["s"][h] for d in ds) / len(ds) for h in range(24)]
    return {"w": sum(w) / len(w), "s": s, "t": sum(t) / len(t),
            "ws": sum(ws) / len(ws) if ws else None}


def analog_profile(P: dict, obs: dict, k: date, target: date,
                   s_mean: float, w_mean: float) -> Optional[list]:
    """Mediaanprofiel van de 5 dagen (laatste 21 t/m k) die qua zon en wind het meest lijken."""
    wk = is_weekendish(target)
    cand = [k - timedelta(j) for j in range(ANALOG_BACK - 1, -1, -1)]
    cand = [d for d in cand if d in P and d in obs and is_weekendish(d) == wk]
    if not cand:
        return None
    sc = [sum(obs[d]["s"]) / 24 for d in cand]
    wc = [sum(obs[d]["w"]) / 24 for d in cand]
    ss = max(_pstd(sc), 1.0)
    sw = max(_pstd(wc), 0.05)
    dist = [abs(a - s_mean) / ss + abs(b - w_mean) / sw for a, b in zip(sc, wc)]
    order = sorted(range(len(cand)), key=lambda i: dist[i])[:ANALOG_N]
    sel = [cand[i] for i in order]
    return [_median([P[d][h] for d in sel]) for h in range(24)]


# ---------------------------------------------------------------------------
# Kenmerken en model
# ---------------------------------------------------------------------------

def tekort_profile(fc: dict, target: date) -> list:
    """Per uur het deel van de vraag (NL+DE) dat wind en zon naar schatting niet dekken."""
    d = DEMAND_GW * (0.85 if is_weekendish(target) else 1.0)
    return [min(1.0, max(0.0, 1.0 - (WIND_GW * fc["w"][h]
                                      + SOLAR_GW_PER_KWM2 * fc["s"][h] / 1000.0) / d))
            for h in range(24)]


def gas_costs(ttf_level: Optional[float]) -> Optional[float]:
    """Marginale kosten van een gascentrale bij tekort, EUR/MWh stroom."""
    return GAS_EFF_F * ttf_level + CO2_EUR if ttf_level is not None else None


def gas_anchor(ttf_level: Optional[float], ttf28: Optional[float], tk: list) -> list:
    """v5.3: verschuiving van de basis per uur door gas (0 als TTF ontbreekt)."""
    if ttf_level is None or ttf28 is None:
        return [0.0] * 24
    d = ttf_level - ttf28
    return [GAS_ANCHOR * d * (0.5 + tk[h]) for h in range(24)]


def ttf_mean_before(ttf: dict, k: date, n: int = REF_DAYS) -> Optional[float]:
    """Gemiddelde TTF-slotkoers over de n dagen vóór k (minstens 5 koersen)."""
    lo, hi = (k - timedelta(n)).isoformat(), k.isoformat()
    vals = [v for d, v in ttf.items() if lo <= d < hi]
    return sum(vals) / len(vals) if len(vals) >= 5 else None


def hour_features(target: date, fc: dict, ref: dict, gas: float,
                  ttf_level: Optional[float] = None, ttf28: Optional[float] = None,
                  base: Optional[list] = None) -> list:
    """24 kenmerkvectoren (zie FEATURES) voor een doeldag.

    De v5.2-kenmerken (vanaf index N_BASE_FEATURES) zijn None als TTF-niveau,
    TTF-gemiddelde of basis ontbreekt; forecast_day vult dan het trainingsgemiddelde
    in (bijdrage 0) en refit slaat zulke rijen over."""
    w_mean = sum(fc["w"]) / 24
    t_mean = sum(fc["t"]) / 24
    wd = target.weekday()
    sat = 1.0 if wd == 5 else 0.0
    sun = 1.0 if (wd == 6 or dagtype(_dt(target)) == "feestdag") else 0.0
    hdd = max(0.0, 15 - t_mean) - max(0.0, 15 - ref["t"])
    tk = tekort_profile(fc, target)
    ok = ttf_level is not None and ttf28 is not None and base is not None
    gd = 2.0 * (ttf_level - ttf28) if ok else None
    gc = gas_costs(ttf_level)
    rows = []
    for h in range(24):
        dw = fc["w"][h] - ref["w"]
        row = [dw, w_mean - ref["w"], fc["s"][h] - ref["s"][h], t_mean - ref["t"],
               sat, sun, gas, dw * dw, hdd]
        t = tk[h]
        if ok:
            row += [gd, gd * t, t * (gc - base[h]), t, t * base[h], t * ttf_level]
        else:
            row += [None] * (len(FEATURES) - N_BASE_FEATURES)
        rows.append(row)
    return rows


def ridge_fit(X: list, y: list, lam: float = RIDGE_LAMBDA) -> dict:
    """Ridge op gestandaardiseerde kenmerken, intercept onbestraft. Pure Python."""
    n, p = len(X), len(X[0])
    mu = [sum(r[j] for r in X) / n for j in range(p)]
    sd = []
    for j in range(p):
        v = math.sqrt(sum((r[j] - mu[j]) ** 2 for r in X) / n)
        sd.append(v if v > 1e-9 else 1.0)
    q = p + 1
    M = [[0.0] * q for _ in range(q)]
    b = [0.0] * q
    for r, yy in zip(X, y):
        z = [(r[j] - mu[j]) / sd[j] for j in range(p)] + [1.0]
        for a in range(q):
            za = z[a]
            b[a] += za * yy
            row = M[a]
            for c in range(q):
                row[c] += za * z[c]
    for a in range(p):
        M[a][a] += lam
    # Gauss-eliminatie met pivotering
    A = [M[i][:] + [b[i]] for i in range(q)]
    for c in range(q):
        piv = max(range(c, q), key=lambda r_: abs(A[r_][c]))
        A[c], A[piv] = A[piv], A[c]
        for r_ in range(q):
            if r_ != c and A[r_][c] != 0:
                f = A[r_][c] / A[c][c]
                for cc in range(c, q + 1):
                    A[r_][cc] -= f * A[c][cc]
    beta = [A[i][q] / A[i][i] for i in range(q)]
    return {"mu": mu, "sd": sd, "beta": beta[:p], "intercept": beta[p]}


def apply_hour(model_h: dict, x: list) -> tuple[float, list]:
    """Correctie in EUR/MWh plus bijdrage per kenmerk (som + intercept = correctie)."""
    contrib = [bj * (xj - m) / s for bj, xj, m, s in
               zip(model_h["beta"], x, model_h["mu"], model_h["sd"])]
    return model_h["intercept"] + sum(contrib), contrib


# ---------------------------------------------------------------------------
# v5.1: patroonmodel (beslisbomen)
# ---------------------------------------------------------------------------

def ttf_level_before(ttf: dict, k: date) -> Optional[float]:
    """Laatste TTF-slotkoers met datum vóór k (de koers van dag k zelf is bij het
    voorspellen vaak nog niet definitief). ttf = {YYYY-MM-DD: close}."""
    ks = [d for d in ttf if d < k.isoformat()]
    return float(ttf[max(ks)]) if ks else None


def recent_level(P: dict, k: date, n: int = 7) -> Optional[float]:
    vals = [v for j in range(n) for v in P.get(k - timedelta(j), [])]
    return sum(vals) / len(vals) if vals else None


def gbm_features(P: dict, k: date, target: date, fc: dict, ref: dict, ttf_level: float,
                 b4: list, an: Optional[list], base: list) -> Optional[list]:
    """24 invoervectoren (zie GBM_FEATURES), of None als er iets ontbreekt."""
    last = P.get(k)
    m7 = recent_level(P, k)
    if last is None or m7 is None or ttf_level is None:
        return None
    an = an or b4
    L = (target - k).days
    wd = target.weekday()
    fd = 1.0 if dagtype(_dt(target)) == "feestdag" else 0.0
    wm, sm, tm = sum(fc["w"]) / 24, sum(fc["s"]) / 24, sum(fc["t"]) / 24
    hdd = max(0.0, 15 - tm)
    lm = sum(last) / 24
    tk = tekort_profile(fc, target)
    gc = gas_costs(ttf_level)
    return [[float(h), float(L), float(wd), fd,
             fc["w"][h], wm, fc["ws"][h], fc["s"][h], sm, fc["t"][h], tm, hdd,
             ttf_level, m7, lm, last[h], b4[h], an[h], base[h],
             ref["w"], ref["s"][h], ref["t"],
             tk[h], gc - base[h], tk[h] * (gc - base[h])] for h in range(24)]


def gbm_predict(gbm: dict, x: list) -> float:
    """
    Som van de bladwaarden over alle bomen. Boomformaat (refit_model_v5.export_trees):
    knoop i heeft feature f[i], drempel t[i], kinderen l[i]/r[i]; een kind < 0 is
    blad ~kind (= -kind - 1) met waarde v[blad]. Links als x[f] <= t, zoals LightGBM.
    """
    total = 0.0
    for tr in gbm["trees"]:
        if not tr["f"]:                      # boom met alleen een blad
            total += tr["v"][0]
            continue
        f, t, lc, rc = tr["f"], tr["t"], tr["l"], tr["r"]
        i = 0
        while i >= 0:
            i = lc[i] if x[f[i]] <= t[i] else rc[i]
        total += tr["v"][~i]
    return total


_FUND_IDX = [GBM_FEATURES.index(n) for n in FUND_FROM_GBM]
_I_TTF = GBM_FEATURES.index("ttf")
_I_TEKORT = GBM_FEATURES.index("tekort")


def fund_features(G: list, target: date, B: Optional[list]) -> Optional[list]:
    """24 invoervectoren van het fundamentmodel (FUND_FEATURES) uit die van het
    patroonmodel: de prijskenmerken vallen weg, dag van het jaar en gaskosten erbij,
    en (v5.5) de buurlandkenmerken B (fc_day["b"]). Zonder B: None."""
    if not B or len(B) != 24:
        return None
    doy = target.timetuple().tm_yday
    js, jc = math.sin(2 * math.pi * doy / 365.25), math.cos(2 * math.pi * doy / 365.25)
    out = []
    for g, b in zip(G, B):
        gc = gas_costs(g[_I_TTF])
        out.append([g[i] for i in _FUND_IDX] + [js, jc, gc, g[_I_TEKORT] * gc] + list(b))
    return out


def gbm_usable(gbm: Optional[dict], features: Optional[list] = None) -> bool:
    """Controleer formaat en de meegeleverde testgevallen (zelfde uitkomst als lightgbm)."""
    if not gbm or gbm.get("features") != (features or GBM_FEATURES) or not gbm.get("trees"):
        return False
    try:
        for case in gbm.get("selftest", []):
            if abs(gbm_predict(gbm, case["x"]) - case["y"]) > 1e-6:
                return False
    except (KeyError, IndexError, TypeError):
        return False
    return True


def lead_alpha(L: int) -> float:
    return ALPHA_BY_LEAD.get(L, ALPHA_BY_LEAD[6] if L > 6 else 1.0)


def band_half(pred: float, L: int, factors: Optional[dict] = None) -> float:
    """Halve bandbreedte. v5.5: factors = {"L": factor} uit model_v5.json ("band"),
    geschat op de live-fouten van de laatste 90 dagen; anders de vaste schaal."""
    scale = None
    if factors:
        scale = factors.get(str(L)) or factors.get(str(min(L, 6)))
    if scale is None:
        scale = BAND_SCALE_BY_LEAD.get(L, 1.0)
    return scale * (BAND_ABS + BAND_REL * abs(pred))


def band_factor(errors: list) -> Optional[float]:
    """errors = |werkelijk - voorspeld| / (BAND_ABS + BAND_REL x |voorspeld|) van één
    horizon. Geeft het BAND_QUANTILE-percentiel, begrensd, of None bij te weinig data."""
    if len(errors) < BAND_MIN_N:
        return None
    s = sorted(errors)
    q = s[min(len(s) - 1, int(BAND_QUANTILE * len(s)))]
    return round(max(BAND_FACTOR_MIN, min(BAND_FACTOR_MAX, q)), 3)


def aansluiting(verschil: float, uren_na: float) -> float:
    """v5.6: correctie in EUR/MWh op een uur, uren_na uur na het laatste bekende uur.
    verschil = echte prijs min voorspelling op dat laatste uur. Het eerste uur erna krijgt
    het hele verschil, daarna loopt het in AANSLUITING_UREN lineair af naar 0."""
    if uren_na < 1:
        return 0.0
    return verschil * max(0.0, 1.0 - (uren_na - 1.0) / AANSLUITING_UREN)


def forecast_day(P: dict, obs: dict, fc_day: dict, k: date, target: date, gas: float,
                 coefs: Optional[dict], gbm: Optional[dict] = None,
                 ttf_level: Optional[float] = None,
                 ttf28: Optional[float] = None,
                 fund: Optional[dict] = None) -> Optional[dict]:
    """
    Voorspelling voor één doeldag. P = prijzen t/m k, obs = waargenomen weerindices,
    fc_day = verwacht weer voor de doeldag {"w","s","t"}, coefs = model_v5.json,
    gbm = data/model_v5_gbm.json (al gecontroleerd met gbm_usable), ttf_level =
    laatste TTF-slotkoers vóór k, ttf28 = gemiddelde TTF over 28 dagen vóór k
    (ttf_mean_before). Zonder gbm is pred het lineaire model alleen.
    fund = data/model_v5_fund.json (al gecontroleerd met gbm_usable(fund, FUND_FEATURES));
    alleen samen met gbm: pred = (1 - FUND_MIX) x 5.3 + FUND_MIX x fundamentmodel.
    Return dict met per uur: base, b4, analog, delta, linear, gbm, p53, fund, pred,
    contrib-groepen.
    """
    L = (target - k).days
    b4 = baseline_v4(P, k, target)
    ref = reference(obs, k)
    if b4 is None or ref is None:
        return None
    s_mean = sum(fc_day["s"]) / 24
    w_mean = sum(fc_day["w"]) / 24
    an = analog_profile(P, obs, k, target, s_mean, w_mean)
    base = [(1 - ANALOG_MIX) * b + ANALOG_MIX * a for b, a in zip(b4, an)] if an else list(b4)
    tk = tekort_profile(fc_day, target)
    anchor = gas_anchor(ttf_level, ttf28, tk)
    base = [b + x for b, x in zip(base, anchor)]
    X = hour_features(target, fc_day, ref, gas, ttf_level, ttf28, base)
    G = (gbm_features(P, k, target, fc_day, ref, ttf_level, b4, an, base)
         if gbm and coefs else None)
    F = fund_features(G, target, fc_day.get("b")) if (G is not None and fund) else None
    alpha = lead_alpha(L)
    hours = []
    for h in range(24):
        delta, contrib, groups = 0.0, [0.0] * len(FEATURES), {}
        if coefs:
            mh = coefs["hours"][h]
            # Ontbrekende v5.2-kenmerken krijgen het trainingsgemiddelde (bijdrage 0);
            # een ouder gewichtenbestand (9 kenmerken) gebruikt alleen de eerste 9.
            x = [mh["mu"][j] if (v is None and j < len(mh["mu"])) else v
                 for j, v in enumerate(X[h][:len(mh["beta"])])]
            delta, c = apply_hour(mh, x)
            contrib = c + [0.0] * (len(FEATURES) - len(c))
            delta = max(-DELTA_CLIP, min(DELTA_CLIP, delta))
        linear = base[h] + alpha * delta
        pred, g_pred = linear, None
        for gname, idx in GROUPS:
            groups[gname] = alpha * sum(contrib[j] for j in idx)
        groups["vast"] = alpha * (coefs["hours"][h]["intercept"] if coefs else 0.0)
        if G is not None:
            g_pred = gbm_predict(gbm, G[h])
            g_pred = max(linear - DELTA_CLIP, min(linear + DELTA_CLIP, g_pred))
            groups["patroon"] = GBM_MIX * (g_pred - linear)
            pred = linear + groups["patroon"]
        p53, f_pred = pred, None
        if F is not None:
            f_pred = gbm_predict(fund, F[h])
            f_pred = max(p53 - DELTA_CLIP, min(p53 + DELTA_CLIP, f_pred))
            groups["fundament"] = FUND_MIX * (f_pred - p53)
            pred = p53 + groups["fundament"]
        hours.append({"hour": h, "b4": b4[h], "analog": an[h] if an else None,
                      "base": base[h], "anchor": anchor[h], "delta": alpha * delta, "linear": linear,
                      "gbm": g_pred, "p53": p53, "fund": f_pred, "pred": pred,
                      "groups": groups, "x": X[h], "lead": L})
    return {"lead": L, "alpha": alpha, "ref": ref, "hours": hours, "gas": gas,
            "model": (MODEL_VERSION if F is not None else
                      MODEL_VERSION_NO_FUND if G is not None else MODEL_VERSION_LINEAR),
            "target": target, "w_mean": w_mean, "s_mean": s_mean,
            "t_mean": sum(fc_day["t"]) / 24,
            "ws_mean": (sum(fc_day["ws"]) / 24) if fc_day.get("ws") else None,
            "s_hour": list(fc_day["s"]), "tekort": tk,
            "ttf": ttf_level, "ttf28": ttf28}


# ---------------------------------------------------------------------------
# Uitleg per uur (factor-paneel op de site, duiding op /morgen)
# ---------------------------------------------------------------------------

def _fmt(x: float, nd: int = 1) -> str:
    return f"{x:.{nd}f}".replace(".", ",")


def explain_hour(day: dict, h: int) -> list[dict]:
    """
    Factorlijst voor één uur. 'eur' = bijdrage in EUR/MWh ten opzichte van de
    v4-baseline; 'points' = dezelfde bijdrage afgerond in ct/kWh (voor de
    bestaande tekstgeneratoren). Som van alle 'eur' + baseline = voorspelling.
    """
    hr = day["hours"][h]
    ref = day["ref"]
    g = hr["groups"]
    wd = day["target"].weekday()
    ws = day.get("ws_mean")
    ref_ws = ref.get("ws")
    dw = day["w_mean"] - ref["w"]
    if dw < -0.08:
        wlabel = "minder wind dan normaal"
    elif dw > 0.08:
        wlabel = "meer wind dan normaal"
    else:
        wlabel = "ongeveer normale wind"
    wtxt = (f"{wlabel} ({_fmt(ws)} m/s op 100 m boven NL en DE, normaal {_fmt(ref_ws)})"
            if ws is not None and ref_ws is not None else wlabel)
    s_h = day["s_hour"][h]
    if ref["s"][h] < 5 and s_h < 5:
        ztxt = "geen zon op dit uur"
    else:
        ztxt = f"instraling {round(s_h)} W/m² (normaal {round(ref['s'][h])} W/m² op dit uur)"
    ttxt = f"{_fmt(day['t_mean'])} °C gemiddeld (normaal {_fmt(ref['t'])} °C)"
    if wd == 5:
        dtxt = "zaterdag"
    elif wd == 6 or dagtype(_dt(day["target"])) == "feestdag":
        dtxt = "zondag of feestdag"
    else:
        dtxt = "werkdag"
    gtxt = f"gasprijs {'+' if day['gas'] >= 0 else ''}{round(day['gas'] * 100)}% t.o.v. de laatste 30 dagen"
    if day.get("ttf") is not None:
        gtxt = f"gasprijs {round(day['ttf'])} EUR/MWh, " + gtxt[len("gasprijs "):]
    tk = day.get("tekort")
    if tk is not None:
        dekking = round(100 * (1 - tk[h]))
        if dekking >= 100:
            stxt = ("wind en zon dekken naar schatting de hele vraag in NL en DE; "
                    "gascentrales zijn op dit uur nauwelijks nodig")
        else:
            stxt = (f"wind en zon dekken naar schatting {dekking}% van de vraag in NL en DE; "
                    f"de rest komt vooral uit gascentrales, en hoe groter dat deel, "
                    f"hoe hoger de prijs")
    anchor = hr.get("anchor", 0.0)
    analog = hr["base"] - hr["b4"] - anchor
    if day.get("ttf") is not None and day.get("ttf28") is not None:
        dg = day["ttf"] - day["ttf28"]
        # v5.3: één vergelijking (28 dagen), dezelfde die de basis verschuift
        if abs(dg) < 1:
            gtxt = (f"gasprijs {round(day['ttf'])} EUR/MWh, ongeveer gelijk aan het gemiddelde "
                    f"van de laatste 28 dagen")
        else:
            gtxt = (f"gasprijs {round(day['ttf'])} EUR/MWh, {_fmt(abs(dg))} "
                    f"{'hoger' if dg > 0 else 'lager'} dan het gemiddelde van de laatste 28 dagen; "
                    f"daarom ligt de basisprijs {'hoger' if dg > 0 else 'lager'}")
    items = [
        ("vergelijkbare dagen", analog,
         "gemiddelde van de 5 dagen uit de laatste 3 weken met het meest vergelijkbare weer"),
        ("wind", g["wind"], wtxt),
        ("zon", g["zon"], ztxt),
        ("temperatuur", g["temperatuur"], ttxt),
        ("dagtype", g["dagtype"], dtxt),
        ("gas", g["gas"] + anchor, gtxt),
        ("vaste correctie", g["vast"], "gemiddelde afwijking van de basisprijs in de training"),
    ]
    if tk is not None and "schaarste" in g:
        items.insert(6, ("schaarste", g["schaarste"], stxt))
    if "patroon" in g:
        items.append(("patroonmodel", g["patroon"],
                      "tweede rekenmodel dat wind, zon, gasprijs en recente prijzen samen "
                      "bekijkt; telt voor de helft mee"))
    if "fundament" in g:
        items.append(("fundamentmodel", g["fundament"],
                      "derde rekenmodel dat de prijs alleen uit weer, gasprijs en kalender "
                      "schat, zonder de prijzen van de afgelopen weken; telt voor een derde mee"))
    return [{"name": n, "eur": round(v, 2), "points": int(round(v / 10.0)), "reason": r}
            for n, v, r in items]
