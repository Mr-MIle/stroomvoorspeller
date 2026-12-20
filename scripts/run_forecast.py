"""
run_forecast.py — Genereert public/data/forecast.json voor de live site.

Wordt aangeroepen door GitHub Actions na `fetch_prices.py` in dezelfde 3u-cron.

Pijplijn:
1. Lees `public/data/prices.json` voor history (minimaal 14 dagen nodig).
2. Fetch Open-Meteo forecast voor De Bilt voor de komende 7 dagen.
3. Fetch Yahoo Finance TTF=F voor laatste ~35 dagen -> current TTF + 30d gemiddelde.
4. Voor elk uur van "morgen 00:00" t/m "+7 dagen 23:00" Amsterdam roep
   `forecast_one()` aan met de juiste inputs.
5. Voer EVENT_PLAUSIBILITY_LAYER uit per uur (v2.1).
6. Schrijf `public/data/forecast.json` met de resultaten.

Faalmodi:
- Geen prices.json beschikbaar -> exit 1 (zonder history geen baseline).
- Open-Meteo niet beschikbaar -> schrijf forecast.json met `error` veld en
  lege `forecasts` lijst, zodat de frontend kan tonen "voorspelling tijdelijk
  niet beschikbaar".
- Yahoo TTF niet beschikbaar -> val terug op `ttf_ratio = 1.0` (neutraal,
  factor_gas geeft 0). De andere factoren blijven werken.

Output-format (v2.1):
{
  "generated_at": ISO-timestamp,
  "currency": "EUR",
  "unit": "EUR/MWh",
  "tz": "Europe/Amsterdam",
  "model_version": "2.1",
  "horizon_start": ISO-timestamp,
  "horizon_end": ISO-timestamp,
  "forecasts": [
    {"time": ISO, "baseline": 25.40, "predicted": 27.43, "lower": 21.40,
     "upper": 33.46, "uncertainty_pct": 0.22, "total_points": 4,
     "days_ahead": 2, "regime": "normaal",
     "sw_ratio_h": 2.15, "sw_ratio_daily": 1.82,
     "wind_ms": 7.5, "temp_c": 14.2, "P_negative": 0.0,
     "event_plausibility_score": 0.52, "event_plausibility_label": "NORMAL",
     "analog_sample_size": 7,
     "actual": 26.10,   # alleen als de day-ahead prijs al bekend is
     "factors": [{"name": "zon", "points": -3, "reason": "..."}, ...]},
    ...
  ]
}
"""

from __future__ import annotations

import json
import math
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

# Importeer modelmodules
sys.path.insert(0, str(Path(__file__).resolve().parent))
from forecast import forecast_one, POINT_WEIGHT          # noqa: E402
import forecast as _forecast_mod                          # noqa: E402  (v3.0 seizoenstoggle)
from fetch_prices import amsterdam_now                   # noqa: E402
from event_plausibility import compute_event_plausibility  # noqa: E402  (v2.1)
try:
    from load_archive import load_same_period as _load_same_period  # noqa: E402
except Exception:  # noqa: BLE001
    _load_same_period = None
try:
    from load_archive import load_range as _load_range  # noqa: E402
except Exception:  # noqa: BLE001
    _load_range = None
# v5 (okt 2026): meerpunts-weer + lineair correctiemodel. Ontbreekt een van deze
# modules, dan draait v4 gewoon door.
try:
    import model_v5 as _m5                                          # noqa: E402
    from weather_points import FORECAST_URL as _WP_FORECAST_URL     # noqa: E402
    from weather_points import fetch_point_series as _wp_fetch      # noqa: E402
except Exception as _exc:  # noqa: BLE001
    _m5 = None
    print(f"[warn] model_v5 niet te laden: {_exc}", file=sys.stderr)

# Modelversie — komt mee in de output zodat de frontend hem kan tonen.
# v2.1: EVENT_PLAUSIBILITY_LAYER toegevoegd als post-processing stap.
MODEL_VERSION = "3.2"   # v3.2: zomerschaarste-regime + amplifier (factor 11, #71) live;
                        # v3.1: schaarste-amplifier (factor 10); v3.0: seizoensfactor

# Seizoensfactor (v3.0): niveaucorrectie uit het prijsarchief van de voorgaande
# jaren. Nj=2 gekozen na backtest winter+zomer 2024/25 (verslaat de naïeve baseline
# op vrijwel alle horizonten; winterbias +8 -> +3). Kill-switch: zet ENABLE_SEASONAL
# op False om de factor uit te zetten zonder verdere code te wijzigen.
ENABLE_SEASONAL = True
SEASONAL_YEARS = 2
SEASONAL_WINDOW = 10

# Schaarste-amplifier (v3.1): niet-lineaire opwaartse correctie tijdens Dunkelflaute
# (REGIME_SCARCITY), spiegelbeeld van de oversupply-correctie. Lost de structurele
# winteronderschatting (~-45 EUR/MWh in schaarste) gericht op zonder het normaal-regime
# te raken (factor is strikt gated op REGIME_SCARCITY). LIVE sinds v3.1 (13 juni 2026)
# na archief-backtest winter 24/25 + 23/24: schaarste-bias -52 -> -24 (24/25), MAE 65 -> 59,
# normaal-regime ongewijzigd, bias nooit positief. SCARCITY_SCALE 1.5 = MAE-optimum.
# Kill-switch: terug op False.
ENABLE_SCARCITY = True
SCARCITY_SCALE = 1.5

# Zomer-schaarste-regime + amplifier (v3.2, #71): windstille hitte-avondpieken
# (juni 2026: 78-122 EUR/MWh te laag op 20-21u). LIVE sinds 5 juli 2026 na
# backtest Z0/Z1 (45d t/m 4 jul): mechanisme bevestigd — overall MAE op elke
# horizon lager, trigger selectief (120/3923 uren, precies de rampzalige),
# uurblokken buiten de trigger byte-identiek. Afstelling v2 (TEMP_MIN 20,
# K_WIND 1.5) na diagnose dat v1 te zwak was en 1+23 juni miste.
# Kill-switch: terug op False.
ENABLE_SUMMER_SCARCITY = True
SUMMER_SCARCITY_SCALE = 1.0

# v4 (backlog #75): nieuwe niveauschatter + opgeschoonde factorset + eerlijke band.
# Uitkomst van de A/B van 17 augustus 2026 (rapport:
# 01-documenten/ab-model-v4-uitkomst.md), gemeten op 334.501 backtestrijen
# 2021-2026 en op 15.425 teruggerekende productievoorspellingen mei-aug 2026:
#   - niveauschatter v4 (28-daagse mediaan op de werkdag/weekend-groep, kwart
#     gewicht op de oude korte mediaan, gedempte trendfactor): -9,3% MAE
#   - bodem onder de niet-lineaire oversupply-correctie: haalt de uitschieters weg
#     die het model in dat regime op MAE 136 brachten (kale baseline: 39)
#   - factorset teruggebracht tot wind, gas, vorige_dag, dagtype, schaarste,
#     zomerschaarste en nonlinear; zon, temperatuur, uurpatroon en seizoen
#     dubbelden met de per-uur-baseline en maakten de fout groter
#   - puntgewicht van 0,030 naar 0,015
# Samen: MAE 30,46 -> 24,1 op de replay, en voor het eerst beter dan de naieve
# baseline op elke horizon. Kill-switch: terug op False.
ENABLE_MODEL_V4 = True
V4_POINT_WEIGHT = 0.015
V4_FACTORS = {"wind", "gas", "vorige_dag", "dagtype", "nonlinear",
              "scarcity", "zomerschaarste"}
V4_NONLINEAR_FLOOR = -3.0

# v5 (3 okt 2026, rapport 01-documenten/ab-model-v5-uitkomst.md):
#   - basis = half v4-baseline over 28 dagen, half het profiel van de 5 dagen uit de
#     laatste 3 weken met het meest vergelijkbare zon en wind;
#   - correctie per uur uit een lineair model op het verwachte weer op 9 windpunten
#     (100 m, NL+DE), 5 zonpunten, temperatuur, dagtype en gas; gewichten wekelijks
#     opnieuw geschat door refit_model_v5.py (public/data/model_v5.json);
#   - historie uit het archief (28 dagen) in plaats van alleen prices.json (16 dagen).
# Eerlijke backtest juli 2024 - sept 2026 met het weer zoals het vooraf verwacht
# werd: MAE 25,2 -> 21,1 EUR/MWh. Live-venster v4 (20 aug - 1 okt 2026): 34,1 -> 28,1.
# v4 rekende tot 16 nov 2026 als schaduw mee (veld predicted_v4); nu alleen terugval.
# Kill-switch: terug op False, dan draait v4 ongewijzigd.
ENABLE_MODEL_V5 = True
V5_HISTORY_DAYS = 40
# v5.1 (14 okt 2026, rapport 01-documenten/ab-model-v5-1-uitkomst.md): de helft van de
# voorspelling komt uit een patroonmodel (beslisbomen, data/model_v5_gbm.json) op
# dezelfde invoer plus gas- en prijsniveau. Backtest jan 2025 - okt 2026 met verwacht
# weer: MAE 21,0 -> 19,7 EUR/MWh. Het lineaire model alleen (v5.0) rekent als schaduw
# mee (veld predicted_v50). Kill-switch: False, dan draait v5.0 ongewijzigd.
ENABLE_MODEL_V5_GBM = True
# v5.4 (27 nov 2026, rapport 01-documenten/ab-fundamentmodel-uitkomst.md): een derde
# komt uit het fundamentmodel (beslisbomen op weer, gas en kalender, zonder prijzen;
# data/model_v5_fund.json). Walk-forward jan 2025 - nov 2026: 21,13 -> 20,65 EUR/MWh.
# 5.3 alleen rekent als schaduw mee (veld predicted_v53). Kill-switch: False, dan
# draait 5.3 ongewijzigd.
# v5.5 (7 dec 2026, 01-documenten/ab-buurlandweer-jeroen-uitkomst.md): het fundamentmodel
# krijgt buurlandweer (BE, N-FR, W-DK, O-UK). Mislukt dat ophalen voor een dag, dan
# rekent 5.3 voor die dag. De band gebruikt de factoren uit model_v5.json ("band").
ENABLE_MODEL_V5_FUND = True

# ---------------------------------------------------------------------------
# Paden
# ---------------------------------------------------------------------------
PROJECT_ROOT       = Path(__file__).resolve().parent.parent
PRICES_FILE        = PROJECT_ROOT / "public" / "data" / "prices.json"
FORECAST_FILE      = PROJECT_ROOT / "public" / "data" / "forecast.json"
PREDICTION_LOG_FILE    = PROJECT_ROOT / "03-data" / "prediction_log.json"
BIAS_CORRECTIONS_FILE  = PROJECT_ROOT / "03-data" / "bias_corrections.json"
MODEL_V5_FILE          = PROJECT_ROOT / "public" / "data" / "model_v5.json"
MODEL_V5_GBM_FILE      = PROJECT_ROOT / "data" / "model_v5_gbm.json"
MODEL_V5_FUND_FILE     = PROJECT_ROOT / "data" / "model_v5_fund.json"

# Hoeveel dagen we prediction-log bewaren (voor bias-correctie en analog search)
PREDICTION_LOG_MAX_DAYS = 90

# Maximale bias-correctie die wordt toegepast (cap ter veiligheid).
BIAS_CORRECTION_MAX_EUR = 50.0

# MOS-correctie ook op v5-uren toepassen? Uit sinds 16 nov 2026: de maandcellen
# ijlen na bij een prijsomslag en maakten v5 25 EUR/MWh slechter (zie bij de aanroep).
MOS_FOR_V5 = False

# P_negative drempel: toon P_negative=0.0 als de voorspelde prijs >= dit niveau is.
# Voorkomt UX-probleem waarbij P_negative > 0.2 bij predicted=90 EUR/MWh (bevinding 4,
# analyse 13 mei 2026). P_negative wordt puur op severity berekend, onafhankelijk van
# de eindprijs — zonder drempel leidt dit tot misleidende waarschuwingen.
P_NEGATIVE_PRICE_THRESHOLD = 20.0   # EUR/MWh

# ---------------------------------------------------------------------------
# Externe endpoints
# ---------------------------------------------------------------------------
OPEN_METEO_FORECAST = "https://api.open-meteo.com/v1/forecast"
YAHOO_TTF           = "https://query1.finance.yahoo.com/v8/finance/chart/TTF=F"

# Locatie De Bilt
DEBILT_LAT = 52.10
DEBILT_LON = 5.18

# ---------------------------------------------------------------------------
# Seizoennorm zonneproductie (KNMI klimatologie De Bilt)
# ---------------------------------------------------------------------------
MONTHLY_SOLAR_NORM_MJ = {
    1: 2.5, 2: 5.0, 3: 9.0, 4: 14.0, 5: 17.5, 6: 18.5,
    7: 18.0, 8: 15.5, 9: 11.0, 10: 6.5, 11: 3.0, 12: 2.0,
}

# Gemiddelde zonsopkomst / -ondergang lokale tijd (Amsterdam) per maand.
# Gebaseerd op KNMI De Bilt (lat 52.1 deg) klimatologie; DST verwerkt in mrt/apr/okt.
DAYLIGHT_HOURS: dict[int, tuple[float, float]] = {
    1:  (8.8, 16.8),
    2:  (8.2, 17.7),
    3:  (7.5, 19.5),
    4:  (6.4, 20.5),
    5:  (5.7, 21.3),
    6:  (5.3, 21.8),
    7:  (5.5, 21.8),
    8:  (6.2, 21.1),
    9:  (7.0, 20.0),
    10: (7.5, 18.5),
    11: (7.8, 17.0),
    12: (8.5, 16.6),
}


# ---------------------------------------------------------------------------
# Hulpfuncties — zon
# ---------------------------------------------------------------------------

def seasonal_solar_norm_mj(dt: datetime) -> float:
    """Seizoennorm met lineaire interpolatie tussen maandgemiddelden."""
    m = dt.month
    d = dt.day
    if d <= 15:
        prev_m = 12 if m == 1 else m - 1
        frac = (d + 15) / 30
        return MONTHLY_SOLAR_NORM_MJ[prev_m] * (1 - frac) + MONTHLY_SOLAR_NORM_MJ[m] * frac
    next_m = 1 if m == 12 else m + 1
    frac = (d - 15) / 30
    return MONTHLY_SOLAR_NORM_MJ[m] * (1 - frac) + MONTHLY_SOLAR_NORM_MJ[next_m] * frac


def hourly_solar_norm_wh(dt: datetime) -> float:
    """Verwachte W/m2 voor dit specifieke uur in De Bilt (KNMI klimatologie).

    Verdeling: sinusvormig profiel tussen zonsopkomst en -ondergang per maand,
    genormaliseerd zodat het dagintegraal overeenkomt met MONTHLY_SOLAR_NORM_MJ.
    Geeft 0.0 voor nachtelijke uren (< zonsopkomst of > zonsondergang).
    """
    daily_norm_mj = seasonal_solar_norm_mj(dt)
    daily_norm_wh = daily_norm_mj * 1000.0 / 3.6   # MJ/m2 -> Wh/m2

    m = dt.month
    rise, sett = DAYLIGHT_HOURS[m]
    h_mid = dt.hour + 0.5

    if h_mid <= rise or h_mid >= sett:
        return 0.0

    raw = math.sin(math.pi * (h_mid - rise) / (sett - rise))
    norm_sum = sum(
        math.sin(math.pi * (hh + 0.5 - rise) / (sett - rise))
        for hh in range(24)
        if rise < hh + 0.5 < sett
    )
    if norm_sum == 0.0:
        return 0.0

    return daily_norm_wh * raw / norm_sum


# ---------------------------------------------------------------------------
# Data-ophaalfuncties
# ---------------------------------------------------------------------------

def fetch_open_meteo_forecast(forecast_days: int = 7) -> tuple[dict, dict]:
    """Haal weersvoorspelling op voor De Bilt.

    Return:
        daily   : {YYYY-MM-DD: {shortwave_mj, wind_ms (op 100m), temp_c}}
        hourly  : {"YYYY-MM-DDTHH:00": W/m2}
    """
    params = {
        "latitude": DEBILT_LAT,
        "longitude": DEBILT_LON,
        "daily": ",".join([
            "shortwave_radiation_sum",
            "wind_speed_10m_max",
            "wind_speed_10m_mean",
            "temperature_2m_mean",
        ]),
        "hourly": "shortwave_radiation",
        "wind_speed_unit": "ms",
        "timezone": "Europe/Amsterdam",
        "forecast_days": forecast_days,
    }
    url = f"{OPEN_METEO_FORECAST}?{urllib.parse.urlencode(params)}"
    req = urllib.request.Request(url, headers={"User-Agent": "stroomvoorspeller/0.1"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.loads(resp.read().decode("utf-8"))

    daily = data.get("daily", {})
    times  = daily.get("time", [])
    sw     = daily.get("shortwave_radiation_sum", [])
    wmean  = daily.get("wind_speed_10m_mean", [])
    wmax   = daily.get("wind_speed_10m_max", [])
    tmean  = daily.get("temperature_2m_mean", [])

    out: dict = {}
    for i, day in enumerate(times):
        w_ms_10m = None
        if i < len(wmean) and wmean[i] is not None:
            w_ms_10m = float(wmean[i])
        elif i < len(wmax) and wmax[i] is not None:
            w_ms_10m = 0.7 * float(wmax[i])
        w_ms_100m = w_ms_10m * 1.38 if w_ms_10m is not None else None
        out[day] = {
            "shortwave_mj": float(sw[i]) if i < len(sw) and sw[i] is not None else None,
            "wind_ms": w_ms_100m,
            "temp_c": float(tmean[i]) if i < len(tmean) and tmean[i] is not None else None,
        }

    hourly_data = data.get("hourly", {})
    h_times = hourly_data.get("time", [])
    h_sw    = hourly_data.get("shortwave_radiation", [])
    hourly_radiation: dict = {}
    for i, t in enumerate(h_times):
        if i < len(h_sw) and h_sw[i] is not None:
            hourly_radiation[t[:16]] = float(h_sw[i])

    return out, hourly_radiation


def fetch_yahoo_ttf(days_back: int = 35) -> dict:
    """Dagelijkse TTF-slotkoersen {YYYY-MM-DD: EUR/MWh}. Sinds nov 2026 via
    ttf_prices (Yahoo-dagdata is kapot; uurdata + cache als terugval)."""
    from ttf_prices import get_ttf
    return get_ttf(days_back)


def compute_ttf_ratio(ttf_series: dict) -> float:
    """Bereken huidige TTF / 30d gemiddelde. 1.0 als data ontbreekt (neutraal)."""
    if not ttf_series:
        return 1.0
    sorted_days = sorted(ttf_series.keys())
    if not sorted_days:
        return 1.0
    current    = ttf_series[sorted_days[-1]]
    history_30 = [ttf_series[d] for d in sorted_days[:-1][-30:]]
    if not history_30:
        return 1.0
    avg = sum(history_30) / len(history_30)
    if avg == 0:
        return 1.0
    return current / avg


# ---------------------------------------------------------------------------
# v5: invoer ophalen
# ---------------------------------------------------------------------------

def load_v5_gbm():
    """Bomen van het patroonmodel (v5.1), of None: dan rekent v5.0 alleen."""
    if _m5 is None or not ENABLE_MODEL_V5_GBM:
        return None
    try:
        gbm = json.loads(MODEL_V5_GBM_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        print(f"[warn] v5.1: {MODEL_V5_GBM_FILE.name} niet bruikbaar ({exc}); "
              f"alleen het lineaire model.", file=sys.stderr)
        return None
    if not _m5.gbm_usable(gbm):
        print("[warn] v5.1: patroonmodel faalt de zelftest; alleen het lineaire model.",
              file=sys.stderr)
        return None
    print(f"[info] v5.1: patroonmodel met {len(gbm['trees'])} bomen van "
          f"{gbm.get('fitted_at')}.", file=sys.stderr)
    return gbm


def load_v5_fund():
    """Bomen van het fundamentmodel (v5.4), of None: dan rekent 5.3 alleen."""
    if _m5 is None or not ENABLE_MODEL_V5_FUND:
        return None
    try:
        fund = json.loads(MODEL_V5_FUND_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        print(f"[warn] v5.4: {MODEL_V5_FUND_FILE.name} niet bruikbaar ({exc}); "
              f"5.3 zonder fundamentmodel.", file=sys.stderr)
        return None
    if not _m5.gbm_usable(fund, _m5.FUND_FEATURES):
        print("[warn] v5.4: fundamentmodel faalt de zelftest; 5.3 zonder fundamentmodel.",
              file=sys.stderr)
        return None
    print(f"[info] v5.4: fundamentmodel met {len(fund['trees'])} bomen van "
          f"{fund.get('fitted_at')}.", file=sys.stderr)
    return fund


def load_v5_inputs(history: list, now_ams: datetime):
    """
    Return (P, idx, k, coefs) of None als v5 niet kan draaien.
      P     {date: [24 prijzen]} uit archief (40 dagen) + prices.json
      idx   {date: weerindices} voor de afgelopen 35 en komende 8 dagen
      k     laatste dag met complete prijzen
      coefs inhoud van model_v5.json
    """
    if _m5 is None or not ENABLE_MODEL_V5:
        return None
    try:
        coefs = json.loads(MODEL_V5_FILE.read_text(encoding="utf-8"))
        if len(coefs.get("hours", [])) != 24:
            raise ValueError("model_v5.json heeft geen 24 uren")
    except (OSError, ValueError) as exc:
        print(f"[warn] v5: model_v5.json niet bruikbaar ({exc}); v4 blijft.", file=sys.stderr)
        return None
    hist = []
    if _load_range is not None:
        try:
            hist = _load_range(now_ams - timedelta(days=V5_HISTORY_DAYS),
                               now_ams + timedelta(days=2))
        except Exception as exc:  # noqa: BLE001
            print(f"[warn] v5: archief lezen mislukt ({exc})", file=sys.stderr)
    P = _m5.prices_by_day(list(hist) + list(history))
    if len(P) < 28:
        print(f"[warn] v5: maar {len(P)} complete prijsdagen; v4 blijft.", file=sys.stderr)
        return None
    try:
        series = _wp_fetch(_WP_FORECAST_URL,
                           {"wind": ["wind_speed_100m"], "solar": ["shortwave_radiation"],
                            "temp": ["temperature_2m"]},
                           {"past_days": 35, "forecast_days": 9})
        # v5.5: buurlandweer apart, zodat een storing alleen het fundamentmodel raakt
        try:
            bur = _wp_fetch(_WP_FORECAST_URL,
                            {"buren": ["wind_speed_100m", "shortwave_radiation",
                                       "temperature_2m"]},
                            {"past_days": 35, "forecast_days": 9})
            if bur.get("time") == series.get("time"):
                series["buren"] = bur.get("buren") or {}
            else:
                print("[warn] v5.5: tijdas buurlandweer wijkt af; 5.3 zonder "
                      "fundamentmodel.", file=sys.stderr)
        except Exception as exc:  # noqa: BLE001
            print(f"[warn] v5.5: buurlandweer ophalen mislukt ({exc}); 5.3 zonder "
                  f"fundamentmodel.", file=sys.stderr)
        idx = _m5.daily_indices(series, "wind_speed_100m", "shortwave_radiation",
                                "temperature_2m")
    except Exception as exc:  # noqa: BLE001
        print(f"[warn] v5: weerpunten ophalen mislukt ({exc}); v4 blijft.", file=sys.stderr)
        return None
    k = max(P)
    print(f"[info] v5: {len(P)} prijsdagen t/m {k}, weer voor {len(idx)} dagen, "
          f"gewichten van {coefs.get('fitted_at')}.", file=sys.stderr)
    return P, idx, k, coefs


# ---------------------------------------------------------------------------
# Bias-correctie (MOS) — laden en toepassen
# ---------------------------------------------------------------------------

def load_bias_corrections(bias_file: Path) -> dict:
    """Laad bias_corrections.json. Retourneer {} als bestand ontbreekt of corrupt is."""
    if not bias_file.exists():
        print(f"[info] {bias_file} ontbreekt — geen bias-correcties toegepast.",
              file=sys.stderr)
        return {}
    try:
        raw = bias_file.read_bytes().rstrip(b"\x00")
        payload = json.loads(raw) if raw else {}
        corrections = payload.get("corrections", {})
        n_active = sum(1 for v in corrections.values() if v.get("apply"))
        print(f"[info] bias_corrections geladen: {len(corrections)} cellen, "
              f"{n_active} actief.", file=sys.stderr)
        return corrections
    except (json.JSONDecodeError, ValueError) as exc:
        print(f"[warn] bias_corrections.json corrupt: {exc}", file=sys.stderr)
        return {}


def infer_regime_bucket_for_bias(fc_dict: dict) -> str:
    """
    Bepaal regime-bucket voor bias-cel-lookup op basis van een forecast-dict.

    Gebruikt 'regime' veld als aanwezig (v2.1). Anders proxy via sw_ratio_h + uur
    (v1.9-compatible logica, gelijk aan compute_bias.py).
    """
    regime = fc_dict.get("regime")
    if regime in ("oversupply", "normaal"):
        return regime
    if regime in ("scarcity", "schaarste"):
        return "scarcity"

    # Proxy voor v1.9-stijl entries of ontbrekend regime-veld
    t_str = fc_dict.get("time", "")
    try:
        hour = datetime.fromisoformat(t_str).hour
    except (ValueError, TypeError):
        hour = None

    sw_ratio_h     = fc_dict.get("sw_ratio_h")
    sw_ratio_daily = fc_dict.get("sw_ratio_daily")

    if sw_ratio_h is not None and hour is not None and 8 <= hour <= 18 and sw_ratio_h >= 1.40:
        return "oversupply"
    if sw_ratio_daily is not None and sw_ratio_daily < 0.60:
        return "scarcity"
    return "normaal"


def apply_bias_correction(fc_dict: dict, corrections: dict, target_dt: datetime) -> dict:
    """
    Pas bias-correctie toe op fc_dict (in-place mutatie).

    Ondersteunt twee celformaten (v3.2):
    - rolling: sleutel '{regime}_h{uur:02d}' (compute_bias.py --mode rolling) —
      heeft voorrang als aanwezig. Recentheidsgewogen fout per regime×uur.
    - legacy:  sleutel '{regime}_h{uur:02d}_m{maand:02d}' — gedrag van vóór v3.2.

    - Pas additief toe als apply == true; clip op +/-BIAS_CORRECTION_MAX_EUR.
    - Voeg factor 'bias_correctie' toe aan fc_dict["factors"] voor transparantie.
    - Retourneer fc_dict (ook gemuteerd in-place).
    """
    if not corrections:
        return fc_dict

    hour  = target_dt.hour
    month = target_dt.month
    regime_bucket = infer_regime_bucket_for_bias(fc_dict)

    # v3.2: rolling-cel (zonder maand) heeft voorrang; val terug op legacy-cel.
    cell_key = f"{regime_bucket}_h{hour:02d}"
    cell = corrections.get(cell_key)
    if cell is None:
        cell_key = f"{regime_bucket}_h{hour:02d}_m{month:02d}"
        cell = corrections.get(cell_key)
    if cell is None or not cell.get("apply"):
        return fc_dict

    bias_raw = float(cell["bias"])
    # Cap op +/-BIAS_CORRECTION_MAX_EUR ter veiligheid
    bias_applied = max(-BIAS_CORRECTION_MAX_EUR, min(BIAS_CORRECTION_MAX_EUR, bias_raw))

    fc_dict["predicted"] = round(fc_dict["predicted"] + bias_applied, 2)
    # Pas ook lower/upper grenzen aan
    fc_dict["lower"] = round(fc_dict.get("lower", 0.0) + bias_applied, 2)
    fc_dict["upper"] = round(fc_dict.get("upper", 0.0) + bias_applied, 2)

    # Voeg factor toe voor transparantie in de UI
    fc_dict.setdefault("factors", []).append({
        "name":   "bias_correctie",
        "points": 0,
        "reason": f"MOS {bias_applied:+.1f} EUR/MWh ({cell_key}, n={cell.get('n', '?')})",
    })

    return fc_dict


# ---------------------------------------------------------------------------
# Prediction log (opslaan + lezen)
# ---------------------------------------------------------------------------

def load_prediction_log(log_file: Path) -> list:
    """Lees prediction_log.json; retourneer [] bij ontbrekend of corrupt bestand."""
    if not log_file.exists():
        return []
    try:
        raw = log_file.read_bytes().rstrip(b"\x00")
        return json.loads(raw) if raw else []
    except (json.JSONDecodeError, ValueError):
        return []


def log_predictions(forecasts: list, log_file: Path) -> None:
    """Schrijf nieuwe voorspellingen weg naar prediction_log.json.

    Schema per entry (v2.1):
        target_time       : ISO-string van het voorspelde uur
        days_ahead        : hoeveel dagen vooruit (2 t/m 7)
        predicted         : EUR/MWh voorspeld
        baseline          : EUR/MWh baseline (regime-aware)
        total_points      : som van alle factorpunten
        model_version     : voor vergelijking na model-updates
        sw_ratio_h        : uurspecifieke zonratio (v1.14)
        sw_ratio_daily    : daggemiddelde zonratio
        wind_ms           : windsnelheid op 100m (v2.1, voor analog search)
        temp_c            : dagtemperatuur (v2.1, voor analog search)
        regime            : gedetecteerd marktregime (v2.1)
        P_negative        : kans op negatieve prijs (v2.1)
        plausibility_score: event plausibility score (v2.1)
        plausibility_label: event plausibility label (v2.1)
        analog_sample_size: aantal historische analogen gevonden (v2.1)
        actual            : werkelijke EPEX-prijs (null totdat update_log.py vult)
        predicted_raw     : kale voorspelling vóór MOS (v3.2)
        predicted_raw_latest / predicted_latest / days_ahead_latest:
                            meest recente (her)voorspelling voor dit doel-uur,
                            ververst per run zolang actual null is (v3.2) —
                            input voor compute_bias.py --mode rolling

    Entries ouder dan PREDICTION_LOG_MAX_DAYS worden gesnoeid; bestaande entries
    worden bij een nieuwe run niet gedupliceerd maar krijgen verse 'latest'-velden.
    """
    existing: list = []
    if log_file.exists():
        try:
            raw = log_file.read_bytes().rstrip(b"\x00")
            existing = json.loads(raw) if raw else []
        except (json.JSONDecodeError, ValueError):
            existing = []

    cutoff_str = (datetime.now(timezone.utc) - timedelta(days=PREDICTION_LOG_MAX_DAYS)).isoformat()
    existing = [e for e in existing if e.get("target_time", "") >= cutoff_str[:10]]

    by_target: dict = {e.get("target_time"): e for e in existing}

    added = 0
    updated = 0
    for fc in forecasts:
        t = fc.get("time", "")
        entry = by_target.get(t)
        if entry is not None:
            # v3.2: doel-uur al gelogd (eerste keer = verste horizon). Ververs de
            # 'latest'-velden zolang de actual nog niet bekend is: de meest recente
            # kale voorspelling (kortste horizon) is de beste maat voor de actuele
            # systematische fout — daar leert de rolling MOS van. De originele
            # velden blijven staan voor de plausibility-laag en horizon-analyses.
            if entry.get("actual") is None:
                entry["predicted_raw_latest"] = fc.get("predicted_raw", fc.get("predicted"))
                entry["predicted_latest"]     = fc.get("predicted")
                entry["days_ahead_latest"]    = fc.get("days_ahead")
                updated += 1
            continue
        existing.append({
            # Voorspellings-metadata
            "target_time":    t,
            "days_ahead":     fc.get("days_ahead"),
            "predicted":      fc.get("predicted"),
            "predicted_raw":  fc.get("predicted_raw", fc.get("predicted")),
            "baseline":       fc.get("baseline"),
            "total_points":   fc.get("total_points"),
            "model_version":  MODEL_VERSION,
            # Weers- en regime-context (v2.1: uitgebreid voor analog search)
            "sw_ratio_h":     fc.get("sw_ratio_h"),
            "sw_ratio_daily": fc.get("sw_ratio_daily"),
            "wind_ms":        fc.get("wind_ms"),
            "temp_c":         fc.get("temp_c"),
            "regime":         fc.get("regime"),
            "P_negative":     fc.get("P_negative"),
            # v5.1: wat het lineaire model alleen (v5.0) zei
            "predicted_v50":  fc.get("predicted_v50"),
            # Plausibility (v2.1)
            "plausibility_score": fc.get("event_plausibility_score"),
            "plausibility_label": fc.get("event_plausibility_label"),
            "analog_sample_size": fc.get("analog_sample_size"),
            # Evaluatie: wordt later aangevuld door update_log.py
            "actual": None,
        })
        added += 1

    if added == 0 and updated == 0:
        return

    log_file.parent.mkdir(parents=True, exist_ok=True)
    log_file.write_bytes(json.dumps(existing, indent=2, ensure_ascii=False).encode("utf-8"))
    print(f"[info] prediction_log: {added} nieuwe entries toegevoegd, "
          f"{updated} 'latest' ververst (totaal {len(existing)}).", file=sys.stderr)


# ---------------------------------------------------------------------------
# Hoofdfunctie
# ---------------------------------------------------------------------------

# 20 dec 2026: hoe oud de vorige v5-voorspelling mag zijn om te blijven staan als v5
# deze run niet kan draaien. Daarna gaat v4 toch door, want een week oude cijfers
# zijn erger dan een voorspelling op seizoensnormen.
KEEP_V5_MAX_HOURS = 24


def keep_previous_v5(known: dict) -> bool:
    """
    Laat de vorige v5-voorspelling staan in plaats van v4 te publiceren.

    Aanleiding: op 4 en 17 dec 2026 gaf Open-Meteo HTTP 429. v5 viel uit en v4
    rekende met seizoensnormen (wind vast 8 m/s); op 17 dec werd dat de dagsnapshot
    (MAE 46 tegen 18-21 op de dagen ervoor). Alleen de bekende day-ahead-prijzen
    ("actual") worden bijgewerkt; generated_at blijft van de run die het maakte.
    Geeft False als er geen bruikbare vorige v5-voorspelling is.
    """
    try:
        prev = json.loads(FORECAST_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    versie = str(prev.get("model_version", ""))
    if not versie.startswith("5") or not prev.get("forecasts"):
        return False
    try:
        gemaakt = datetime.fromisoformat(prev["generated_at"])
    except (KeyError, TypeError, ValueError):
        return False
    leeftijd = (datetime.now(timezone.utc) - gemaakt).total_seconds() / 3600
    if leeftijd > KEEP_V5_MAX_HOURS:
        print(f"[warn] Vorige v5-voorspelling is {leeftijd:.0f} uur oud (max "
              f"{KEEP_V5_MAX_HOURS}); v4 gaat door.", file=sys.stderr)
        return False
    bijgewerkt = 0
    for fc_dict in prev["forecasts"]:
        price = known.get(fc_dict.get("time"))
        if price is not None and fc_dict.get("actual") != round(float(price), 2):
            fc_dict["actual"] = round(float(price), 2)
            bijgewerkt += 1
    if bijgewerkt:
        FORECAST_FILE.write_text(json.dumps(prev, indent=2, ensure_ascii=False))
    print(f"[warn] v5 kon niet draaien; vorige voorspelling ({versie}, "
          f"{leeftijd:.1f} uur oud) blijft staan, {bijgewerkt} bekende prijzen "
          f"bijgewerkt. Geen v4 op seizoensnormen, niets in het prediction_log.",
          file=sys.stderr)
    return True


def main() -> int:
    if not PRICES_FILE.exists():
        print(f"[err] {PRICES_FILE} ontbreekt; draai eerst fetch_prices.py.", file=sys.stderr)
        return 1

    prices_payload = json.loads(PRICES_FILE.read_text(encoding="utf-8"))

    # Bewaar integriteit van de prediction_log: alleen echte ENTSO-E data mag
    # als basis dienen voor voorspellingen en als actual worden weggeschreven.
    if prices_payload.get("source") == "sample":
        print(
            "[warn] prices.json bevat sample-data — forecast.json en prediction_log "
            "worden niet overschreven om vervuiling met nep-data te voorkomen.",
            file=sys.stderr,
        )
        return 0

    history = prices_payload.get("prices", [])
    if not history:
        print("[err] prices.json bevat geen prijzen.", file=sys.stderr)
        return 1
    print(f"[info] {len(history)} prijzen ingelezen uit prices.json", file=sys.stderr)

    # v3.0: seizoensfactor aanzetten (alleen hier, in main, zodat het importeren van
    # run_forecast door andere scripts de globale ENABLED_FACTORS niet muteert).
    # v4: de seizoensfactor telt niet meer mee, dus het archief inlezen kost alleen
    # tijd. Zet ENABLE_MODEL_V4 uit en de oude route komt ongewijzigd terug.
    seasonal_enabled = (ENABLE_SEASONAL and not ENABLE_MODEL_V4
                        and _load_same_period is not None)
    if seasonal_enabled:
        _forecast_mod.ENABLED_FACTORS.add("seizoen")
        print(f"[info] Seizoensfactor AAN (Nj={SEASONAL_YEARS}, w={SEASONAL_WINDOW}).",
              file=sys.stderr)
    elif ENABLE_SEASONAL:
        print("[warn] Seizoensfactor gewenst maar load_archive niet beschikbaar; uit.",
              file=sys.stderr)

    # v3.1: schaarste-amplifier (default uit). Zelfde uitrolpad als de seizoensfactor:
    # alleen hier in main() aanzetten zodat het importeren van run_forecast door andere
    # scripts de globale ENABLED_FACTORS niet muteert.
    if ENABLE_SCARCITY:
        _forecast_mod.ENABLED_FACTORS.add("scarcity")
        _forecast_mod.SCARCITY_SCALE = SCARCITY_SCALE
        print(f"[info] Schaarste-amplifier AAN (scale={SCARCITY_SCALE}).", file=sys.stderr)

    # v3.2 (#71): zomer-schaarste-regime + amplifier (default uit). Zet zowel de
    # regime-detectie als de factor aan — alleen hier in main(), zodat importeren
    # van run_forecast de globale forecast-state niet muteert.
    if ENABLE_SUMMER_SCARCITY:
        _forecast_mod.ENABLE_SUMMER_SCARCITY_REGIME = True
        _forecast_mod.ENABLED_FACTORS.add("zomerschaarste")
        _forecast_mod.SUMMER_SCARCITY_SCALE = SUMMER_SCARCITY_SCALE
        print(f"[info] Zomerschaarste-amplifier AAN (scale={SUMMER_SCARCITY_SCALE}).",
              file=sys.stderr)

    # v4 (#75): niveauschatter, factorset, puntgewicht en band in een keer.
    # Staat na de andere vlaggen zodat V4_FACTORS de eerder toegevoegde factoren
    # overschrijft in plaats van andersom.
    if ENABLE_MODEL_V4:
        _forecast_mod.BASELINE_MODE = "v4"
        _forecast_mod.NONLINEAR_FLOOR = V4_NONLINEAR_FLOOR
        _forecast_mod.UNCERTAINTY_MODE = "v4"
        _forecast_mod.POINT_WEIGHT = V4_POINT_WEIGHT
        _forecast_mod.ENABLED_FACTORS = set(V4_FACTORS)
        globals()["MODEL_VERSION"] = "4.0"   # komt mee in forecast.json en het log
        print(f"[info] Model v4 rekent mee als schaduw en terugval voor v5 "
              f"(baseline v4, punten x{V4_POINT_WEIGHT}, factoren {sorted(V4_FACTORS)}, "
              f"band 80%); welk model de voorspelling levert staat verderop "
              f"('v5 gebruikt voor ... uren').", file=sys.stderr)

    now_ams     = amsterdam_now()
    today_start = now_ams.replace(hour=0, minute=0, second=0, microsecond=0)
    horizon_start = today_start + timedelta(days=1)
    horizon_end   = today_start + timedelta(days=8)  # exclusive

    # Open-Meteo
    print("[info] Open-Meteo forecast ophalen...", file=sys.stderr)
    try:
        weather, hourly_radiation = fetch_open_meteo_forecast(forecast_days=8)
        print(f"[info] {len(weather)} dagen dagrapporten; "
              f"{len(hourly_radiation)} uurwaarden straling.", file=sys.stderr)
    except (urllib.error.URLError, urllib.error.HTTPError, KeyError) as exc:
        print(f"[err] Open-Meteo fout: {exc}", file=sys.stderr)
        weather           = {}
        hourly_radiation  = {}

    # Yahoo TTF
    print("[info] Yahoo TTF historie ophalen...", file=sys.stderr)
    ttf_series = fetch_yahoo_ttf(days_back=35)
    ttf_ratio  = compute_ttf_ratio(ttf_series)
    print(f"[info] TTF ratio (current/30d): {ttf_ratio:.3f}", file=sys.stderr)

    # Vorige-dag-prijs lookup (voor factor_vorige_dag)
    prices_by_iso: dict = {}
    for entry in history:
        t_str = entry.get("time", "")
        try:
            t_norm = datetime.fromisoformat(t_str).replace(
                minute=0, second=0, microsecond=0, tzinfo=None
            ).isoformat()
            prices_by_iso[t_norm] = float(entry["price"])
        except (ValueError, KeyError):
            continue
    print(f"[info] {len(prices_by_iso)} uurprijzen geindexeerd voor prior-day lookup.",
          file=sys.stderr)

    # v2.1: laad prediction_log voor EVENT_PLAUSIBILITY_LAYER.
    # Eenmalig geladen; meegegeven als read-only referentie aan compute_event_plausibility().
    print("[info] prediction_log laden voor plausibility-berekening...", file=sys.stderr)
    historical_log = load_prediction_log(PREDICTION_LOG_FILE)
    print(f"[info] {len(historical_log)} historische entries beschikbaar "
          f"voor analogie-zoekopdracht.", file=sys.stderr)

    # MOS bias-correcties eenmalig laden voor de forecast-loop (v2.2).
    print("[info] bias_corrections.json laden...", file=sys.stderr)
    bias_corrections = load_bias_corrections(BIAS_CORRECTIONS_FILE)

    # ---------------------------------------------------------------------------
    # Seizoensnorm wind + temp als fallback bij ontbrekende Open-Meteo waarden.
    # Waarden zijn bewuste neutrale schattingen gebaseerd op KNMI De Bilt:
    #   wind: 8 m/s op 100m (jaargemiddelde NL landstations, gecorrigeerd 10m->100m)
    #   temp: interpolatie op basis van MONTHLY_TEMP_NORM_C hieronder.
    # Fix 1 + 3 (2026-05-10): stille dag-skip vervangen door per-dag logging en
    # fallback op seizoensnormen, zodat dagen nooit meer ontbreken in de prognose.
    # ---------------------------------------------------------------------------
    MONTHLY_TEMP_NORM_C = {
        1: 3.5, 2: 4.0, 3: 7.0, 4: 10.5, 5: 14.5, 6: 17.5,
        7: 19.5, 8: 19.5, 9: 16.0, 10: 12.0, 11: 7.5, 12: 4.5,
    }
    FALLBACK_WIND_MS = 8.0

    def seasonal_temp_norm(dt: datetime) -> float:
        """Lineaire interpolatie van maandtemperatuur (KNMI De Bilt klimatologie)."""
        m = dt.month
        d = dt.day
        if d <= 15:
            prev_m = 12 if m == 1 else m - 1
            frac = (d + 15) / 30
            return MONTHLY_TEMP_NORM_C[prev_m] * (1 - frac) + MONTHLY_TEMP_NORM_C[m] * frac
        next_m = 1 if m == 12 else m + 1
        frac = (d - 15) / 30
        return MONTHLY_TEMP_NORM_C[m] * (1 - frac) + MONTHLY_TEMP_NORM_C[next_m] * frac

    # v5: invoer eenmalig laden. Lukt dat niet, dan draait v4 ongewijzigd.
    v5_inputs = load_v5_inputs(history, now_ams)
    v5_gas = ttf_ratio - 1.0
    v5_gbm = load_v5_gbm() if v5_inputs is not None else None
    v5_fund = load_v5_fund() if v5_gbm is not None else None
    v5_used = 0
    v5_models: set = set()

    forecasts: list = []
    skipped = 0
    cursor = horizon_start
    while cursor < horizon_end:
        day_key = cursor.strftime("%Y-%m-%d")
        wx = weather.get(day_key) or {}

        # Fix 1: log per dag welk veld ontbreekt (i.p.v. stille skip).
        # Fix 3: vul ontbrekende velden aan met seizoensnormen als fallback.
        # Eerder werd de hele dag overgeslagen zodra een veld None was, wat leidde
        # tot gaten in de weekprognose (bijv. een ontbrekende donderdag). Nu wordt
        # een dag alleen nog overgeslagen als er helemaal geen weerdata is en het
        # seizoensfallback-mechanisme ook mislukt -- wat in de praktijk nooit
        # voorkomt omdat de normen altijd berekend kunnen worden.
        missing_fields = [k for k in ("shortwave_mj", "wind_ms", "temp_c") if wx.get(k) is None]
        weather_is_fallback = bool(missing_fields)   # v2.3: bewaar of fallback-normen gebruikt zijn
        if missing_fields:
            for field in missing_fields:
                if field == "shortwave_mj":
                    fallback_val = round(seasonal_solar_norm_mj(cursor), 2)
                    wx["shortwave_mj"] = fallback_val
                    print(
                        f"[warn] {day_key}: shortwave_mj ontbreekt in Open-Meteo response"
                        f" -- seizoensnorm {fallback_val} MJ/m2 gebruikt.",
                        file=sys.stderr,
                    )
                elif field == "wind_ms":
                    wx["wind_ms"] = FALLBACK_WIND_MS
                    print(
                        f"[warn] {day_key}: wind_ms ontbreekt in Open-Meteo response"
                        f" -- fallback {FALLBACK_WIND_MS} m/s (100m) gebruikt.",
                        file=sys.stderr,
                    )
                elif field == "temp_c":
                    fallback_val = round(seasonal_temp_norm(cursor), 1)
                    wx["temp_c"] = fallback_val
                    print(
                        f"[warn] {day_key}: temp_c ontbreekt in Open-Meteo response"
                        f" -- seizoensnorm {fallback_val} grC gebruikt.",
                        file=sys.stderr,
                    )

        sw_ratio_daily = wx["shortwave_mj"] / seasonal_solar_norm_mj(cursor)
        wind           = wx["wind_ms"]
        temp           = wx["temp_c"]
        days_ahead     = (cursor.replace(hour=0) - today_start).days

        # v3.0: seizoensdata uit het archief voor deze target-dag (1x per dag).
        seasonal_history = None
        if seasonal_enabled:
            try:
                seasonal_history = _load_same_period(
                    cursor, years_back=SEASONAL_YEARS, window_days=SEASONAL_WINDOW)
            except Exception as exc:  # noqa: BLE001
                print(f"[warn] seizoensdata laden mislukt ({day_key}): {exc}", file=sys.stderr)
                seasonal_history = None

        # v5: één berekening per doeldag
        v5_day = None
        if v5_inputs is not None:
            P5, idx5, k5, coefs5 = v5_inputs
            fc_day = idx5.get(cursor.date())
            if fc_day is not None:
                k_eff = min(k5, cursor.date() - timedelta(days=1))
                try:
                    v5_day = _m5.forecast_day(P5, idx5, fc_day, k_eff, cursor.date(),
                                              v5_gas, coefs5, v5_gbm,
                                              _m5.ttf_level_before(ttf_series, k_eff),
                                              _m5.ttf_mean_before(ttf_series, k_eff),
                                              v5_fund)
                except Exception as exc:  # noqa: BLE001
                    print(f"[warn] v5 {day_key}: {exc}; v4 voor deze dag.", file=sys.stderr)
            else:
                print(f"[warn] v5 {day_key}: geen volledig weer; v4 voor deze dag.",
                      file=sys.stderr)

        for hour in range(24):
            target_dt = cursor.replace(hour=hour, minute=0, second=0, microsecond=0)

            # v1.14: uurlijkse solar_ratio
            hour_key    = target_dt.strftime("%Y-%m-%dT%H:00")
            measured_wh = hourly_radiation.get(hour_key)
            norm_wh     = hourly_solar_norm_wh(target_dt)

            if measured_wh is not None and norm_wh >= 10.0:
                sw_ratio_h = measured_wh / norm_wh
            else:
                sw_ratio_h = sw_ratio_daily

            # v1.8: vorige-dag-prijs voor factor_vorige_dag
            prior_dt       = target_dt - timedelta(days=1)
            prior_dt_naive = prior_dt.replace(tzinfo=None)
            prior_day_price = prices_by_iso.get(prior_dt_naive.isoformat())

            fc = forecast_one(
                target_dt=target_dt,
                history=history,
                shortwave_ratio=sw_ratio_h,
                wind_ms=wind,
                temp_c=temp,
                ttf_ratio=ttf_ratio,
                days_ahead=days_ahead,
                prior_day_price=prior_day_price,
                seasonal_history=seasonal_history,
            )
            if fc is None:
                skipped += 1
                continue

            # Bouw het forecast-dict voor dit uur
            fc_dict = {
                "time":            target_dt.isoformat(),
                "baseline":        fc.baseline,
                "predicted":       fc.predicted,
                # v3.2: kale modeluitvoer vóór MOS — de rolling bias-correctie
                # leert van deze waarde, niet van het gecorrigeerde getal
                # (voorkomt een feedback-lus waarin correcties op correcties stapelen).
                "predicted_raw":   fc.predicted,
                "lower":           round(fc.lower, 2),
                "upper":           round(fc.upper, 2),
                "uncertainty_pct": fc.uncertainty_pct,
                "total_points":    fc.total_points,
                "days_ahead":      fc.days_ahead,
                "regime":          fc.regime,
                "sw_ratio_h":      round(sw_ratio_h, 3),
                "sw_ratio_daily":  round(sw_ratio_daily, 3),
                # v2.1: weerswaarden en extreme-event-kans voor plausibility layer
                "wind_ms":         round(wind, 2),
                "temp_c":          round(temp, 1),
                "P_negative":      fc.extreme_event_prob,
                # v4: alleen de factoren die meetellen komen mee naar de site.
                # Vóór v4 stonden er ook factoren in met permanent 0 punten; die
                # maakten het factor-paneel langer zonder iets uit te leggen.
                "factors":         [
                    {"name": fs.name, "points": fs.points, "reason": fs.reason}
                    for fs in fc.factors
                    if fs.name in _forecast_mod.ENABLED_FACTORS
                ],
            }

            # v5: vervang voorspelling, band en factoren. v4 blijft alleen staan als
            # terugval voor dagen zonder v5-invoer. De schaduwmeting (predicted_v4)
            # is op 16 nov 2026 gestopt: v5 hield stand (MAE 60 tegen 73,6 EUR/MWh
            # op 3.960 dezelfde uren, #93).
            fc_dict["model"] = "4.0"
            if v5_day is not None:
                hr5 = v5_day["hours"][hour]
                pred5 = round(hr5["pred"], 2)
                # v5.5: bandfactor per horizon uit de refit (live-fouten, 90 dagen)
                half5 = _m5.band_half(pred5, v5_day["lead"],
                                      (coefs5.get("band") or {}).get("factors"))
                fc_dict.update({
                    "baseline":        round(hr5["b4"], 2),
                    "predicted":       pred5,
                    "predicted_raw":   pred5,
                    "lower":           round(pred5 - half5, 2),
                    "upper":           round(pred5 + half5, 2),
                    "uncertainty_pct": round(half5 / abs(pred5), 4) if abs(pred5) > 1e-6 else 1.0,
                    "total_points":    0,
                    "lead_days":       v5_day["lead"],
                    "model":           v5_day["model"],
                    "factors":         _m5.explain_hour(v5_day, hour),
                })
                if hr5.get("gbm") is not None:
                    # v5.1: wat het lineaire model alleen (v5.0) zei (schaduwmeting)
                    fc_dict["predicted_v50"] = round(hr5["linear"], 2)
                if hr5.get("fund") is not None:
                    # v5.4: wat 5.3 zonder fundamentmodel zei (schaduwmeting)
                    fc_dict["predicted_v53"] = round(hr5["p53"], 2)
                v5_used += 1
                v5_models.add(v5_day["model"])

            # v2.1: EVENT_PLAUSIBILITY_LAYER
            # Wijzigt fc_dict["predicted"] NIET. Voegt plausibility-metadata toe.
            # v2.3: als weerdata ontbreekt (fallback-normen), sla analogie-zoek over.
            # Fallback-waarden (wind=8 m/s, solar=seizoensnorm) liggen buiten de
            # ±2 m/s windtolerantie van alle echte log-entries → anders altijd 0 analogen.
            if weather_is_fallback:
                fc_dict.update({
                    "event_plausibility_score": None,
                    "event_plausibility_label": "NORMAL",
                    "analog_sample_size":       None,
                })
            else:
                plausibility_input = {
                    "target_time": fc_dict["time"],
                    "predicted":   fc_dict["predicted"],
                    "solar_ratio": fc_dict["sw_ratio_h"],
                    "wind_ms":     fc_dict["wind_ms"],
                    "temp_c":      fc_dict["temp_c"],
                    "P_negative":  fc_dict["P_negative"],
                }
                plausibility = compute_event_plausibility(plausibility_input, historical_log)
                fc_dict.update(plausibility)

            # MOS bias-correctie (v2.2): additief toepassen na alle andere berekeningen.
            # Corrigeert structurele modelfouten per (uur, regime, maand)-cel.
            # De correctie wordt ook zichtbaar in fc_dict["factors"] voor transparantie.
            # Niet voor v5-uren (16 nov 2026): de maandcellen leerden de onderschatting
            # van 1-7 nov (kou, ~280 EUR/MWh) en telden vanaf 8 nov +20 tot +50 op
            # terwijl de prijs naar ~185 zakte. MAE 2-7 dagen vooruit, snapshots
            # 11-15 nov: 61,0 met MOS, 36,4 zonder. v5 is zonder MOS gevalideerd.
            if v5_day is None or MOS_FOR_V5:
                apply_bias_correction(fc_dict, bias_corrections, target_dt)

            # P_negative drempel (v2.2): toon P_negative=0.0 als de (gecorrigeerde)
            # voorspelde prijs >= P_NEGATIVE_PRICE_THRESHOLD EUR/MWh is.
            # Voorkomt misleidende negatieve-prijs-waarschuwingen bij hoge prijzen
            # (bevinding 4, analyse 13 mei 2026: P_neg=0.60 bij pred=90 EUR/MWh).
            if fc_dict.get("predicted", 0.0) >= P_NEGATIVE_PRICE_THRESHOLD:
                fc_dict["P_negative"] = 0.0

            forecasts.append(fc_dict)

        cursor += timedelta(hours=24)

    print(f"[info] {len(forecasts)} voorspellingen gegenereerd; {skipped} overgeslagen.",
          file=sys.stderr)
    if v5_used:
        globals()["MODEL_VERSION"] = max(v5_models)
        print(f"[info] v5 gebruikt voor {v5_used} van {len(forecasts)} uren.", file=sys.stderr)

    # Uren waarvan de day-ahead prijs al bekend is (morgen, na de veiling van
    # ~13:00) krijgen die prijs als "actual". "predicted" blijft de modeluitvoer:
    # het prediction log en de prestatiemeting meten het model daartegen.
    known = {e.get("time"): e.get("price") for e in history}

    # 20 dec 2026: v5 viel uit (meestal het weer, Open-Meteo 429). Dan de vorige
    # v5-voorspelling laten staan in plaats van v4 op seizoensnormen te publiceren.
    if ENABLE_MODEL_V5 and not v5_used and keep_previous_v5(known):
        return 0

    for fc_dict in forecasts:
        price = known.get(fc_dict["time"])
        if price is not None:
            fc_dict["actual"] = round(float(price), 2)

    payload = {
        "generated_at":  datetime.now(timezone.utc).isoformat(),
        "currency":      "EUR",
        "unit":          "EUR/MWh",
        "tz":            "Europe/Amsterdam",
        "model_version": MODEL_VERSION,
        "horizon_start": horizon_start.isoformat(),
        "horizon_end":   (horizon_end - timedelta(seconds=1)).isoformat(),
        "forecasts":     forecasts,
    }
    if v5_used and v5_inputs is not None:
        payload["model_v5"] = {
            "fitted_at":      v5_inputs[3].get("fitted_at"),
            "train_to":       v5_inputs[3].get("train_to"),
            "last_price_day": str(v5_inputs[2]),
            "hours_v5":       v5_used,
            "gbm_fitted_at":  v5_gbm.get("fitted_at") if v5_gbm else None,
            "band_factors":   (v5_inputs[3].get("band") or {}).get("factors"),
        }
    if not weather:
        payload["error"] = "Open-Meteo niet beschikbaar; geen voorspelling deze run."
    elif not forecasts:
        payload["error"] = "Geen voorspellingen kunnen genereren (insufficient history?)"

    FORECAST_FILE.parent.mkdir(parents=True, exist_ok=True)
    FORECAST_FILE.write_text(json.dumps(payload, indent=2, ensure_ascii=False))
    print(f"[ok] Geschreven: {FORECAST_FILE}", file=sys.stderr)

    # Log predictions voor bias-correctie en plausibility-evaluatie
    if forecasts:
        try:
            log_predictions(forecasts, PREDICTION_LOG_FILE)
        except Exception as exc:
            print(f"[warn] prediction_log schrijven mislukt: {exc}", file=sys.stderr)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
