"""
generate_performance.py — stroomvoorspeller.nl
Genereert public/data/performance.json op basis van gearchiveerde forecasts
en werkelijke ENTSO-E prijzen.

Vereist:
  - public/data/prices.json (bevat 'history' dict met werkelijke EPEX-prijzen)
  - data/forecast_archive/forecast_YYYY-MM-DD.json (dagelijkse snapshots)

Gebruik:
  python scripts/generate_performance.py

Output:
  public/data/performance.json
"""

import json
import os
import statistics
from datetime import date, datetime, timezone, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

# ---------------------------------------------------------------------------
# Paden
# ---------------------------------------------------------------------------
ROOT = Path(__file__).resolve().parent.parent
PRICES_JSON = ROOT / "public" / "data" / "prices.json"
ARCHIVE_DIR = ROOT / "data" / "forecast_archive"
BENCHMARK_DIR = ROOT / "data" / "benchmark_archive"
PRICE_ARCHIVE_DIR = ROOT / "public" / "data" / "archief"
OUTPUT_JSON = ROOT / "public" / "data" / "performance.json"

# Modelversie-geschiedenis (handmatig bijhouden)
MODEL_HISTORY = [
    {"version": "1.0", "date": "2026-04-01", "mae_eur_mwh": None,  "notes": "Initieel model"},
    {"version": "1.3", "date": "2026-04-05", "mae_eur_mwh": None,  "notes": "Gewicht 4%→2%, factor-symmetrisering"},
    {"version": "1.6", "date": "2026-04-29", "mae_eur_mwh": 14.8,  "notes": "Zondag-boost, plafond bereikt"},
    {"version": "2.0", "date": "2026-05-06", "mae_eur_mwh": 13.1,  "notes": "Gewicht 1,5%→3%, regime-detectie v1.12"},
    {"version": "2.1", "date": "2026-05-07", "mae_eur_mwh": None,  "notes": "Mediaan baseline, zon-blokkering uurpatroon"},
    {"version": "3.0", "date": "2026-06-07", "mae_eur_mwh": None,  "notes": "Seizoensfactor + herziene factorset (v3.0-backtest)"},
    {"version": "3.1", "date": "2026-06-13", "mae_eur_mwh": None,  "notes": "Dunkelflaute-amplifier (schaarste-correctie); winterbias −52 → −24"},
    {"version": "3.2", "date": "2026-07-05", "mae_eur_mwh": None,  "notes": "Zomerschaarste-regime + amplifier (windstille hitte, avondramp 18-22u)"},
    {"version": "4.0", "date": "2026-08-17", "mae_eur_mwh": None,  "notes": "Nieuwe niveauschatter (28d werkdag/weekend + trend), bodem op de oversupply-correctie, 7 factoren, band 80%"},
    {"version": "5.0", "date": "2026-10-03", "mae_eur_mwh": None,  "notes": "Weer op 9 windpunten en 5 zonpunten (NL+DE), vergelijkbare dagen, lineaire correctie per uur; backtest met verwacht weer 25,2 -> 21,1"},
    {"version": "5.1", "date": "2026-10-14", "mae_eur_mwh": None,  "notes": "Patroonmodel (beslisbomen op weer, gas- en prijsniveau) telt voor de helft mee; backtest jan 2025 - okt 2026 21,0 -> 19,7"},
    {"version": "5.2", "date": "2026-11-10", "mae_eur_mwh": None,  "notes": "Gas en schaarste: gaskosten en het tekort aan wind en zon per uur in beide rekenmodellen; lab sep 2025 - nov 2026 22,9 -> 22,6, duur gas + weinig wind/zon 38,8 -> 34,0"},
    {"version": "5.3", "date": "2026-11-10", "mae_eur_mwh": None,  "notes": "Gas-ankering: basisprijs schuift mee met TTF t.o.v. 28 dagen (sterker bij weinig wind/zon); lab 22,56 -> 22,49, stijgend gas + weinig wind/zon 34,0 -> 31,6"},
    {"version": "5.4", "date": "2026-11-27", "mae_eur_mwh": None,  "notes": "Fundamentmodel (beslisbomen op weer, gas en kalender, zonder prijzen) telt voor een derde mee; walk-forward jan 2025 - nov 2026 21,13 -> 20,65"},
    {"version": "5.5", "date": "2026-12-07", "mae_eur_mwh": None,  "notes": "Buurlandweer (wind BE/N-FR/W-DK/O-UK, temperatuur Parijs/Brussel) in het fundamentmodel; band per horizon gekalibreerd op 90 dagen live-fouten; walk-forward jan 2025 - dec 2026 21,50 -> 21,19"},
    {"version": "5.6", "date": "2026-12-29", "mae_eur_mwh": None,  "notes": "Aansluiting op het laatste bekende uur: het verschil loopt in 48 uur af naar 0; walk-forward jan 2025 - dec 2026, eerste voorspelde dag 17,84 -> 16,61"},
]

CURRENT_MODEL_VERSION = "5.6"

# Evaluatievenster: afgelopen N dagen
EVAL_WINDOW_DAYS = 30


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def load_prices():
    """Werkelijke prijzen {iso_hour_str: epex_eur_mwh}.

    v5: prices.json bevat maar ~16 dagen, waardoor het "30-dagenvenster" in de
    praktijk 15 dagen besloeg. Daarom eerst de maandbestanden uit het archief van
    de laatste drie maanden, daarna prices.json (nieuwste waarden winnen).
    """
    entries = []
    if PRICE_ARCHIVE_DIR.exists():
        months = sorted(PRICE_ARCHIVE_DIR.glob("20??-??.json"))[-3:]
        for mp in months:
            try:
                entries.extend(json.loads(mp.read_text(encoding="utf-8")).get("prices", []))
            except (OSError, ValueError):
                print(f"[WARN] Archiefmaand onleesbaar: {mp}")
    with open(PRICES_JSON, encoding="utf-8") as f:
        data = json.load(f)
    data = {"prices": entries + data.get("prices", [])}

    actuals = {}
    # prices.json structuur: {"prices": [{"time": "2026-04-14T08:00:00+02:00", "price": 52.1, ...}, ...]}
    for entry in data.get("prices", []):
        hour_str = entry.get("hour") or entry.get("time") or entry.get("timestamp")
        epex = entry.get("epex") or entry.get("epex_eur_mwh") or entry.get("price")
        if hour_str and epex is not None:
            # Normaliseer naar UTC ISO-string zonder subseconden
            try:
                dt = datetime.fromisoformat(hour_str.replace("Z", "+00:00"))
                key = dt.strftime("%Y-%m-%dT%H:00:00Z")
                actuals[key] = float(epex)
            except ValueError:
                pass

    return actuals


def dag_voor_veiling(generated_at):
    """Datum (Nederlandse tijd) waarop een snapshot is gemaakt, of None als dat niet
    voor 12:00 was. Om 12:00 sluit de veiling; een latere voorspelling voor morgen kent
    nieuwer weer en vaak de uitslag al. De bestandsnaam telt niet: GitHub startte deze
    run tot 29 dec 2026 vaak uren te laat, soms pas de volgende dag."""
    try:
        t = datetime.fromisoformat(str(generated_at).replace("Z", "+00:00"))
    except ValueError:
        return None
    if t.tzinfo is None:
        return None
    t = t.astimezone(ZoneInfo("Europe/Amsterdam"))
    return t.date() if t.hour < 12 else None


def load_archive(prefix="forecast", directory=None):
    """Laad forecast-archiefbestanden met een gegeven prefix.

    prefix="forecast"   -> de dagelijkse snapshot (na publicatie van de day-ahead)
    prefix="preauction" -> de snapshot van voor de veiling; alleen die kan een
                           eerlijke D+1-meting opleveren, zie de toelichting in main().
    """
    adir = directory or ARCHIVE_DIR
    if not adir.exists():
        print(f"[WARN] Archief-map niet gevonden: {adir}")
        return []

    archives = []
    for path in sorted(adir.glob(f"{prefix}_*.json")):
        # Bestandsnaam = <prefix>_YYYY-MM-DD.json
        stem = path.stem
        parts = stem.split("_", 1)
        if len(parts) != 2:
            continue
        try:
            snap_date = date.fromisoformat(parts[1])
        except ValueError:
            continue

        with open(path, encoding="utf-8") as f:
            try:
                data = json.load(f)
            except json.JSONDecodeError:
                print(f"[WARN] Ongeldig JSON: {path}")
                continue

        if prefix == "preauction":
            snap_date = dag_voor_veiling(data.get("generated_at"))
            if snap_date is None:
                continue

        # forecast.json structuur: {"forecasts": [{"time": "...", "predicted": 55.0, "lower": ..., "upper": ...}]}
        fc_dict = {}
        snap_model = str(data.get("model_version", ""))
        for entry in data.get("forecasts", []):
            hour_str = entry.get("hour") or entry.get("time")
            fc_val = entry.get("epex_forecast") or entry.get("forecast_eur_mwh") or entry.get("predicted")
            if fc_val is None:
                fc_val = entry.get("price")          # benchmark-archief
            band_low = entry.get("band_low") or entry.get("lower")
            band_high = entry.get("band_high") or entry.get("upper")
            if hour_str and fc_val is not None:
                try:
                    dt = datetime.fromisoformat(hour_str.replace("Z", "+00:00"))
                    key = dt.strftime("%Y-%m-%dT%H:00:00Z")
                    v50 = entry.get("predicted_v50")
                    v53 = entry.get("predicted_v53")
                    fc_dict[key] = {
                        "forecast": float(fc_val),
                        "band_low": float(band_low) if band_low is not None else None,
                        "band_high": float(band_high) if band_high is not None else None,
                        "model": str(entry.get("model") or snap_model),
                        "forecast_v50": float(v50) if v50 is not None else None,
                        "forecast_v53": float(v53) if v53 is not None else None,
                    }
                except ValueError:
                    pass

        archives.append((snap_date, fc_dict))

    return archives


def _eb_uit_config() -> float:
    """Energiebelasting excl. btw uit config.json (taxes); valt terug op het tarief van 2026."""
    try:
        pad = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public", "data", "config.json")
        with open(pad, encoding="utf-8") as f:
            return float(json.load(f)["taxes"]["energiebelasting_per_kwh"])
    except Exception:
        return 0.0916


_EB = _eb_uit_config()


def classify(epex_eur_mwh):
    """Klassificeer EPEX-prijs naar bucket (zelfde logica als app.js classify())."""
    # Omreken naar ct/kWh incl. belasting (gem. opslag + EB + btw)
    # Aanname: gem. opslag = 0.021 EUR/kWh, EB uit config.json (taxes), btw = 1.21
    inclusive_ct = (epex_eur_mwh / 1000 + 0.021 + _EB) * 1.21 * 100
    if inclusive_ct < 0:
        return "negatief"
    elif inclusive_ct < 14:
        return "very_cheap"
    elif inclusive_ct < 22:
        return "cheap"
    elif inclusive_ct < 28:
        return "normal"
    elif inclusive_ct < 38:
        return "pricey"
    else:
        return "very_pricey"


def naive_forecast(actuals, target_dt, daytype, known_until=None):
    """Naïeve voorspelling: mediaan van hetzelfde uur over de laatste 7 (werkdag) of
    14 (weekend) dagen.

    v5: known_until = laatste dag waarvan de prijzen op het voorspelmoment bekend
    waren. Tot oktober 2026 telde de naïeve vergelijking ook dagen mee die op dat
    moment nog niet bekend waren (doel-1 t/m doel-7), en kreeg ze dus informatie
    die het model niet had. Nu eindigt het venster op known_until.
    """
    window = 14 if daytype == "weekend" else 7
    offset = 1
    if known_until is not None:
        offset = max(1, (target_dt.date() - known_until).days)
    candidates = []
    for d in range(offset, offset + window):
        candidate_dt = target_dt - timedelta(days=d)
        key = candidate_dt.strftime("%Y-%m-%dT%H:00:00Z")
        if key in actuals:
            candidates.append(actuals[key])
    if candidates:
        return statistics.median(candidates)
    return None


def day_type(dt):
    """Werkdag of weekend (vereenvoudigd, geen feestdagen)."""
    return "weekend" if dt.weekday() >= 5 else "werkdag"


# ---------------------------------------------------------------------------
# Hoofd-berekening
# ---------------------------------------------------------------------------

def compute_performance():
    print("[INFO] Laden prices.json...")
    actuals = load_prices()
    print(f"[INFO] {len(actuals)} werkelijke uren geladen.")

    print("[INFO] Laden forecast-archief...")
    archives = load_archive()
    print(f"[INFO] {len(archives)} archief-snapshots gevonden.")

    if not archives:
        print("[WARN] Geen archief-data. performance.json wordt leeg gegenereerd.")

    # Evaluatievenster
    today = date.today()
    window_start = today - timedelta(days=EVAL_WINDOW_DAYS)

    # Verzamel matched pairs: (actual, forecast, horizon_days, hour_of_day, bucket_actual, within_band, naive)
    pairs = []

    for snap_date, fc_dict in archives:
        if snap_date < window_start:
            continue  # buiten evaluatievenster

        for hour_str, fc_entry in fc_dict.items():
            try:
                target_dt = datetime.fromisoformat(hour_str.replace("Z", "+00:00"))
            except ValueError:
                continue

            target_date = target_dt.date()
            horizon = (target_date - snap_date).days

            # Alleen horizon 2–7; dag 0/1 zijn exacte ENTSO-E-prijzen
            if horizon < 2 or horizon > 7:
                continue

            # Actual beschikbaar?
            if hour_str not in actuals:
                continue

            actual = actuals[hour_str]
            forecast = fc_entry["forecast"]
            band_low = fc_entry.get("band_low")
            band_high = fc_entry.get("band_high")

            # Naïef — alleen met prijzen die bij de snapshot bekend waren. De snapshot
            # is de laatste run van de dag (na de publicatie van morgen), dus t/m dag+1.
            naive = naive_forecast(actuals, target_dt, day_type(target_dt),
                                   known_until=snap_date + timedelta(days=1))

            # Within band
            within_band = False
            if band_low is not None and band_high is not None:
                within_band = band_low <= actual <= band_high

            pairs.append({
                "actual": actual,
                "forecast": forecast,
                "naive": naive,
                "horizon": horizon,
                "hour": target_dt.hour,
                "date": str(target_date),
                "bucket_actual": classify(actual),
                "bucket_forecast": classify(forecast),
                "within_band": within_band,
                "error": abs(forecast - actual),
                "signed_error": forecast - actual,
                "model": fc_entry.get("model", ""),
                "forecast_v50": fc_entry.get("forecast_v50"),
                "forecast_v53": fc_entry.get("forecast_v53"),
                "snap": snap_date,
                "key": hour_str,
            })

    # ---------------------------------------------------------------------------
    # Aggregeer metrics
    # ---------------------------------------------------------------------------

    def mae(ps):
        if not ps:
            return None
        return round(sum(p["error"] for p in ps) / len(ps), 2)

    def mae_vs_naive_pct(ps):
        valid = [p for p in ps if p["naive"] is not None]
        if not valid:
            return None
        mae_model = sum(p["error"] for p in valid) / len(valid)
        mae_naive = sum(abs(p["actual"] - p["naive"]) for p in valid) / len(valid)
        if mae_naive == 0:
            return None
        return round((mae_model - mae_naive) / mae_naive * 100, 1)

    def direction_hit(ps):
        valid = [p for p in ps if p["naive"] is not None]
        if not valid:
            return None
        hits = sum(
            1 for p in valid
            if (p["forecast"] - p["naive"]) * (p["actual"] - p["naive"]) > 0
        )
        return round(hits / len(valid), 3)

    def within_band_pct(ps):
        if not ps:
            return None
        return round(sum(1 for p in ps if p["within_band"]) / len(ps), 3)

    def percentile(sorted_vals, q):
        """Lineair-geïnterpoleerde percentiel (q in 0..1) op een gesorteerde lijst."""
        if not sorted_vals:
            return None
        if len(sorted_vals) == 1:
            return sorted_vals[0]
        idx = q * (len(sorted_vals) - 1)
        lo = int(idx)
        hi = min(lo + 1, len(sorted_vals) - 1)
        frac = idx - lo
        return sorted_vals[lo] * (1 - frac) + sorted_vals[hi] * frac

    def error_distribution(ps):
        """Verdeling van de absolute fout: percentielen, aandeel-binnen-drempels,
        empirische band en histogram van de getekende fout. Alles in EUR/MWh.
        Dit voedt de begrijpelijke kopregel ('8 op de 10 uur binnen X ct')."""
        if not ps:
            return None
        abs_errs = sorted(p["error"] for p in ps)
        signed = [p["signed_error"] for p in ps]
        n = len(abs_errs)

        # Aandeel binnen vaste ct-drempels (1 ct = 10 EUR/MWh)
        share_within = []
        for ct in (2, 3, 4, 5):
            thr = ct * 10
            cnt = sum(1 for e in abs_errs if e <= thr)
            share_within.append({"ct": ct, "pct": round(cnt / n, 3)})

        p50 = percentile(abs_errs, 0.50)
        p80 = percentile(abs_errs, 0.80)
        p90 = percentile(abs_errs, 0.90)

        # Histogram van de getekende fout (voorspeld − werkelijk), bins van 10 EUR/MWh.
        # Negatief = model voorspelde te laag, positief = te hoog.
        edges = list(range(-50, 60, 10))  # -50..50
        hist = []
        # Onderste overflow
        hist.append({
            "label": "< -5 ct", "center_ct": -5.5,
            "n": sum(1 for s in signed if s < edges[0]),
        })
        for i in range(len(edges) - 1):
            lo, hi = edges[i], edges[i + 1]
            hist.append({
                "label": f"{lo/10:.0f}..{hi/10:.0f} ct",
                "center_ct": round((lo + hi) / 2 / 10, 1),
                "n": sum(1 for s in signed if lo <= s < hi),
            })
        # Bovenste overflow
        hist.append({
            "label": "> 5 ct", "center_ct": 5.5,
            "n": sum(1 for s in signed if s >= edges[-1]),
        })

        return {
            "n_hours": n,
            "p50_eur_mwh": round(p50, 2),
            "p80_eur_mwh": round(p80, 2),
            "p90_eur_mwh": round(p90, 2),
            "empirical_band_ct": round(p80 / 10, 1),  # ± band die ~80% dekt
            "share_within": share_within,
            "signed_error_hist": hist,
        }

    # Overall
    overall = {
        "n_hours": len(pairs),
        "mae_eur_mwh": mae(pairs),
        "mae_vs_naive_pct": mae_vs_naive_pct(pairs),
        "direction_hit_rate": direction_hit(pairs),
        "within_band_pct": within_band_pct(pairs),
        "error_distribution": error_distribution(pairs),
    }

    # Per horizon
    by_horizon = []
    for h in range(2, 8):
        hp = [p for p in pairs if p["horizon"] == h]
        by_horizon.append({
            "horizon_days": h,
            "n_hours": len(hp),
            "mae_eur_mwh": mae(hp),
            "mae_vs_naive_pct": mae_vs_naive_pct(hp),
            "direction_hit_rate": direction_hit(hp),
        })

    # Per uur van de dag
    by_hour_of_day = []
    for h in range(24):
        hp = [p for p in pairs if p["hour"] == h]
        by_hour_of_day.append({
            "hour": h,
            "n_hours": len(hp),
            "mae_eur_mwh": mae(hp),
        })

    # Per prijsbucket
    buckets = ["negatief", "very_cheap", "cheap", "normal", "pricey", "very_pricey"]
    by_price_bucket = []
    for b in buckets:
        actual_in_bucket = [p for p in pairs if p["bucket_actual"] == b]
        correct = [p for p in actual_in_bucket if p["bucket_forecast"] == b]
        recall = round(len(correct) / len(actual_in_bucket), 3) if actual_in_bucket else None
        by_price_bucket.append({
            "bucket": b,
            "n_hours": len(actual_in_bucket),
            "mae_eur_mwh": mae(actual_in_bucket),
            "recall": recall,
        })

    # Dagelijkse serie
    daily_map = {}
    for p in pairs:
        d = p["date"]
        if d not in daily_map:
            daily_map[d] = []
        daily_map[d].append(p)

    daily_series = []
    for d in sorted(daily_map):
        dp = daily_map[d]
        daily_series.append({
            "date": d,
            "n_hours": len(dp),
            "mae_eur_mwh": mae(dp),
            "avg_actual_eur_mwh": round(sum(p["actual"] for p in dp) / len(dp), 2),
            "avg_forecast_eur_mwh": round(sum(p["forecast"] for p in dp) / len(dp), 2),
        })

    # ---------------------------------------------------------------------------
    # D+1, gemeten voor de veiling
    # ---------------------------------------------------------------------------
    # De dagelijkse snapshot wordt pas na 14:00 genomen, en dan staan de prijzen voor
    # morgen al vast bij EPEX. Een "voorspelling" van D+1 uit die snapshot is dus geen
    # voorspelling maar een kopie van de uitslag; daarom telt horizon 1 hierboven niet mee.
    # preauction_YYYY-MM-DD.json wordt 's ochtends weggeschreven, voordat de veiling
    # sluit. Alleen die snapshot levert een cijfer op dat vergelijkbaar is met wat andere
    # partijen "een dag vooruit" noemen.
    d1_pairs = []
    for snap_date, fc_dict in load_archive("preauction"):
        if snap_date < window_start:
            continue
        for hour_str, fc_entry in fc_dict.items():
            try:
                target_dt = datetime.fromisoformat(hour_str.replace("Z", "+00:00"))
            except ValueError:
                continue
            if (target_dt.date() - snap_date).days != 1:
                continue
            if hour_str not in actuals:
                continue
            actual = actuals[hour_str]
            forecast = fc_entry["forecast"]
            band_low, band_high = fc_entry.get("band_low"), fc_entry.get("band_high")
            d1_pairs.append({
                "actual": actual,
                "forecast": forecast,
                "naive": naive_forecast(actuals, target_dt, day_type(target_dt),
                                        known_until=snap_date),
                "date": str(target_dt.date()),
                "within_band": (band_low is not None and band_high is not None
                                and band_low <= actual <= band_high),
                "error": abs(forecast - actual),
            })

    if d1_pairs:
        d1_dates = sorted({p["date"] for p in d1_pairs})
        met_naive = [p for p in d1_pairs if p["naive"] is not None]
        mae_d1 = sum(p["error"] for p in d1_pairs) / len(d1_pairs)
        mae_naive = (sum(abs(p["naive"] - p["actual"]) for p in met_naive) / len(met_naive)
                     if met_naive else None)
        d1_preauction = {
            "n_hours": len(d1_pairs),
            "n_days": len(d1_dates),
            "first_date": d1_dates[0],
            "last_date": d1_dates[-1],
            "mae_eur_mwh": round(mae_d1, 2),
            "mae_vs_naive_pct": (round((mae_d1 - mae_naive) / mae_naive * 100, 1)
                                 if mae_naive else None),
            "within_band_pct": round(sum(1 for p in d1_pairs if p["within_band"]) / len(d1_pairs), 3),
        }
    else:
        d1_preauction = None
        print("[INFO] Geen snapshots van voor de veiling in het venster; D+1 blijft leeg.")

    # ---------------------------------------------------------------------------
    # v5: per modelversie, v5.0 als schaduw, en een externe meetlat
    # ---------------------------------------------------------------------------
    by_model = []
    for mv in sorted({p["model"] for p in pairs if p["model"]}):
        mp = [p for p in pairs if p["model"] == mv]
        by_model.append({"model_version": mv, "n_hours": len(mp), "mae_eur_mwh": mae(mp)})

    # De v4-schaduw (shadow_v4) is op 16 nov 2026 gestopt (#93): v5 hield stand,
    # 60 tegen 73,6 EUR/MWh op 3.960 dezelfde uren.

    # v5.1: zelfde uren, met en zonder patroonmodel.
    sh50 = [p for p in pairs if p.get("forecast_v50") is not None]
    shadow_v50 = None
    if sh50:
        shadow_v50 = {
            "n_hours": len(sh50),
            "mae_v51_eur_mwh": mae(sh50),
            "mae_v50_eur_mwh": round(sum(abs(p["forecast_v50"] - p["actual"]) for p in sh50) / len(sh50), 2),
        }

    # v5.4: zelfde uren, met en zonder fundamentmodel.
    sh53 = [p for p in pairs if p.get("forecast_v53") is not None]
    shadow_v53 = None
    if sh53:
        shadow_v53 = {
            "n_hours": len(sh53),
            "mae_v54_eur_mwh": mae(sh53),
            "mae_v53_eur_mwh": round(sum(abs(p["forecast_v53"] - p["actual"]) for p in sh53) / len(sh53), 2),
        }

    # Andere modellen als meetlat: dezelfde snapshotdag, hetzelfde doeluur,
    # dezelfde werkelijke prijs. Alleen uren die beide modellen voorspelden tellen.
    def compare_benchmark(prefix, naam):
        bench = {sd: fc for sd, fc in load_archive(prefix, BENCHMARK_DIR)
                 if sd >= window_start}
        bp = []
        for p in pairs:
            b = bench.get(p["snap"], {}).get(p["key"])
            if b is not None:
                bp.append((p, b["forecast"]))
        if not bp:
            return None
        col = f"mae_{prefix}_eur_mwh"
        per_h = []
        for h in range(2, 8):
            hp = [(p, b) for p, b in bp if p["horizon"] == h]
            if hp:
                per_h.append({
                    "horizon_days": h, "n_hours": len(hp),
                    "mae_eigen_eur_mwh": round(sum(p["error"] for p, _ in hp) / len(hp), 2),
                    col: round(sum(abs(b - p["actual"]) for p, b in hp) / len(hp), 2),
                })
        return {
            "naam": naam,
            "n_hours": len(bp),
            "n_snapshots": len({p["snap"] for p, _ in bp}),
            "mae_eigen_eur_mwh": round(sum(p["error"] for p, _ in bp) / len(bp), 2),
            col: round(sum(abs(b - p["actual"]) for p, b in bp) / len(bp), 2),
            "by_horizon": per_h,
        }

    # EpexPredictor (open source, ook achter dynamisch-tarief.nl).
    benchmark = compare_benchmark("epexpredictor", "EpexPredictor (github.com/b3nn0/EpexPredictor)")
    # WattWanneer (wattwanneer.nl), vastgelegd sinds 10 nov 2026.
    benchmark_wattwanneer = compare_benchmark("wattwanneer", "WattWanneer (wattwanneer.nl)")

    # ---------------------------------------------------------------------------
    # Samenvoegen en schrijven
    # ---------------------------------------------------------------------------
    dates = sorted(daily_map.keys()) if daily_map else []
    # Het werkelijke venster is korter dan EVAL_WINDOW_DAYS zodra het archief korter is -
    # en dat is na elke modelwissel het geval, omdat de meting dan opnieuw begint.
    window_days_actual = (
        (date.fromisoformat(dates[-1]) - date.fromisoformat(dates[0])).days + 1
        if dates else 0
    )
    result = {
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "model_version": CURRENT_MODEL_VERSION,
        "evaluation_window_days": EVAL_WINDOW_DAYS,
        "window_days_actual": window_days_actual,
        "horizon_min_days": 2,
        "horizon_max_days": 7,
        "horizon_note": (
            "Horizon 2 tot 7 dagen. Dag 1 telt hier niet mee: op het moment van de "
            "dagelijkse meting staan de prijzen van morgen al vast bij EPEX, dus dat "
            "zou geen voorspelling zijn. Zie d1_preauction voor de losse D+1-meting."
        ),
        "d1_preauction": d1_preauction,
        "first_date": dates[0] if dates else None,
        "last_date": dates[-1] if dates else None,
        "overall": overall,
        "by_horizon": by_horizon,
        "by_hour_of_day": by_hour_of_day,
        "by_price_bucket": by_price_bucket,
        "daily_series": daily_series,
        "by_model": by_model,
        "shadow_v50": shadow_v50,
        "shadow_v53": shadow_v53,
        "benchmark": benchmark,
        "benchmark_wattwanneer": benchmark_wattwanneer,
        "naive_note": ("Naïef = mediaan van hetzelfde uur over de laatste 7 (weekend: 14) "
                       "dagen waarvan de prijs op het voorspelmoment bekend was."),
        "model_history": MODEL_HISTORY,
    }

    OUTPUT_JSON.parent.mkdir(parents=True, exist_ok=True)
    with open(OUTPUT_JSON, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)

    n_pairs = len(pairs)
    n_dates = len(dates)
    print(f"[OK] performance.json geschreven ({n_pairs} matched pairs, {n_dates} dagen, "
          f"venster {window_days_actual}d, D+1 {'ja' if d1_preauction else 'nog niet'}).")



if __name__ == "__main__":
    compute_performance()
