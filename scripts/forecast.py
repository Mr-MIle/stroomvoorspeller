"""
forecast.py — model 4: niveauschatter plus puntensysteem voor day-ahead prijzen.

Sinds 3 oktober 2026 levert model 5 (model_v5.py) de voorspelling. Model 4 is de
terugval voor dagen waarvoor model 5 geen invoer heeft, en levert het marktregime en de
kans op een negatieve prijs. Eerdere versies (1 t/m 3) staan in de git-historie van voor
25 december 2026; de uitkomsten staan in 01-documenten.

Alle bedragen zijn in EUR/MWh tenzij anders vermeld.
"""

from __future__ import annotations
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Optional
import math


# Officiële NL vrije dagen 2025-2027.
# Let op: Bevrijdingsdag (5 mei) is alleen vrij in lustrum-jaren (2020, 2025, 2030).
# 2026 en 2027 zijn GEEN lustrum, dus niet opgenomen.
# 2027: Pasen = 28 maart (berekend via Gregoriaanse methode).
NL_FEESTDAGEN = {
    # 2024 — Pasen = 31 maart (v5: nodig voor de training op data sinds 2024)
    "2024-01-01", "2024-03-29", "2024-03-31", "2024-04-01", "2024-04-27",
    "2024-05-09", "2024-05-19", "2024-05-20",
    "2024-12-25", "2024-12-26",
    # 2025 — Koningsdag viel op zondag 27 april en schoof naar zaterdag 26 april
    "2025-01-01", "2025-04-18", "2025-04-20", "2025-04-21", "2025-04-26",
    "2025-05-05",  # Bevrijdingsdag 2025 — 80e lustrum ✓
    "2025-05-29", "2025-06-08", "2025-06-09",
    "2025-12-25", "2025-12-26",
    # 2026 — Pasen = 5 april
    "2026-01-01", "2026-04-03", "2026-04-05", "2026-04-06", "2026-04-27",
    "2026-05-14", "2026-05-24", "2026-05-25",  # Hemelvaart, Pinksteren
    "2026-12-25", "2026-12-26",
    # 2027 — Pasen = 28 maart
    "2027-01-01", "2027-03-26", "2027-03-28", "2027-03-29", "2027-04-27",
    "2027-05-06", "2027-05-16", "2027-05-17",  # Hemelvaart, Pinksteren
    "2027-12-25", "2027-12-26",
}

# Dagen waarop DE+BE (en vaak FR) vrij zijn maar NL NIET.
# v1.7: gebruikt om baseline-besmetting te voorkomen — als een historische
# werkdag toevallig een EU-feestdag was (bijv. 1 mei), zijn de prijzen van
# die dag structureel afwijkend (buurland-overschot drukt de prijs) en
# mogen ze niet meewegen in de baseline van een gewone werkdag.
CROSSBORDER_FEESTDAGEN = {
    "2024-05-01",  # v5: training sinds 2024
    "2025-05-01",
    "2026-05-01",  # Dag van de Arbeid (DE+BE+FR vrij, NL open)
    "2027-05-01",  # Dag van de Arbeid
}

# Eén punt verschuift de voorspelling met 1,5%.
POINT_WEIGHT = 0.015

# Factoren die meetellen. Zon, temperatuur, uurpatroon en seizoen vielen op 17 augustus
# 2026 af: die zitten al in de baseline per uur (01-documenten/ab-model-v4-uitkomst.md).
ENABLED_FACTORS = {"wind", "gas", "vorige_dag", "dagtype", "nonlinear",
                   "scarcity", "zomerschaarste"}

# v1.6: zondag-boost voor weersfactoren.
# Backtest v3 toonde een hardnekkige bias van +27 EUR/MWh op zondag-uren die niet
# door de v1.4 weekend-baseline-fix werd opgelost. Op zondag is de basale stroomvraag
# lager (geen industrie, weinig commercieel) dus dezelfde MWh aan zon- en
# windproductie drukt de prijs sterker. Een zonnige+winderige zondag laat prijzen
# diep zakken; een bewolkte+windstille zondag piekt de prijs juist. v1.6 versterkt
# alleen op zondag de zon- en wind-factoren met deze multiplier; andere dagen
# ongewijzigd. Andere factoren (temperatuur, gas, dagtype, uurpatroon) blijven 1x.
ZONDAG_BOOST = 2

# ---- Marktregimes (v1.7 sectie 5) ----
# Het model detecteert eerst het regime, dat bepaalt welke aanvullende
# correcties van toepassing zijn (o.a. niet-lineaire oversupply-factor).
REGIME_NORMAL     = "normaal"       # Normaal Evenwicht
REGIME_OVERSUPPLY = "oversupply"    # Hernieuwbare Oversupply
REGIME_SCARCITY   = "schaarste"     # Schaarste / Dunkelflaute (winter)
REGIME_SCARCITY_SUMMER = "zomerschaarste"  # v3.2 (#71): windstille hitte, avondramp
REGIME_TRANSITION = "transitie"     # Transitie / Volatiliteit (toekomstig)


@dataclass
class FactorScore:
    """Score van één factor met uitleg voor logging/UI."""
    name: str
    points: int
    reason: str


@dataclass
class Forecast:
    """Resultaat van één uurvoorspelling."""
    target_iso: str
    baseline: float            # EUR/MWh
    factors: list[FactorScore]
    total_points: int
    predicted: float           # EUR/MWh
    uncertainty_pct: float     # 0..1
    days_ahead: int
    regime: str = REGIME_NORMAL          # v1.7: gedetecteerd marktregime
    extreme_event_prob: float = 0.0      # v1.7: kans op negatieve prijs (0..1)
    band_half: Optional[float] = None    # v4: halve bandbreedte in EUR/MWh

    # v4: de band wordt als absolute halfbreedte bijgehouden zodra die bekend is.
    # De oude vorm (predicted x (1 +/- pct)) klapt om bij een negatieve voorspelling:
    # bij predicted = -20 en pct = 1,2 kwam de ondergrens boven de bovengrens uit.
    @property
    def lower(self) -> float:
        if self.band_half is not None:
            return self.predicted - self.band_half
        return self.predicted * (1 - self.uncertainty_pct)

    @property
    def upper(self) -> float:
        if self.band_half is not None:
            return self.predicted + self.band_half
        return self.predicted * (1 + self.uncertainty_pct)


# ---- Hulpfuncties ----

def is_feestdag(dt: datetime) -> bool:
    return dt.strftime("%Y-%m-%d") in NL_FEESTDAGEN

def is_crossborder_feestdag(dt: datetime) -> bool:
    return dt.strftime("%Y-%m-%d") in CROSSBORDER_FEESTDAGEN

def dagtype(dt: datetime) -> str:
    """werkdag | weekend | feestdag — voor baseline-grouping."""
    if is_feestdag(dt):
        return "feestdag"
    wd = dt.weekday()
    return "weekend" if wd >= 5 else "werkdag"


# ================= v4: niveauschatter (backlog #75) =================
# WAAROM. De baseline was de mediaan van hetzelfde uur en hetzelfde dagtype over
# 7 dagen (14 in het weekend). Dat zijn ~5 datapunten, en op horizon 5-7 vallen
# de meeste daarvan buiten de bekende historie, waardoor het venster stilletjes
# terugvalt op nog minder punten. Een backtest over 2021-2026 (alle uren, alle
# horizonten) laat zien dat een langer venster op de werkdag/weekend-groep
# stelselmatig nauwkeuriger is: 28 dagen scheelt 8-10% MAE, in de zomer van 2026
# zelfs 15%. De korte mediaan blijft voor een kwart meewegen zodat een verse
# dagtype-eigenaardigheid niet helemaal verdwijnt, en een gedempte trendfactor
# (gemiddelde van 7 dagen gedeeld door dat van 28 dagen, tot de macht 0,25)
# vangt op dat een lang venster in een stijgende of dalende markt achterloopt.
#
# Deze route is bewust anders dan de niveauverschuiving-detectie van v3.3: die
# probeerde één verse waarneming te laten winnen van de mediaan en kon een
# eendaagse uitschieter niet van een echte verschuiving onderscheiden. Hier
# verandert niet de gevoeligheid voor één punt, maar de steekproefgrootte.

V4_SHORT_WEIGHT = 0.25        # gewicht van de korte mediaan (het oude gedrag)
V4_LONG_DAYS = 28             # lang venster, werkdag/weekend-groep
V4_TREND_POWER = 0.25         # demping van de trendfactor
V4_TREND_SHORT = 7
V4_TREND_LONG = 28
V4_TREND_CLIP = (0.5, 2.0)    # trendfactor nooit verder dan halvering/verdubbeling


def _v4_parts(target_dt: datetime, history: list[dict]):
    """Korte mediaan, lange mediaan en trendfactor uit de bekende historie."""
    if not history:
        return None, None, 1.0

    parsed = [(datetime.fromisoformat(e["time"]), e["price"]) for e in history]
    # Anker = het laatste bekende uur VOOR het doel-uur. Door hier al op het
    # doel-uur af te kappen kan een aanroeper die per ongeluk latere prijzen
    # meestuurt de vensters niet verschuiven: prijzen op of na het doel-uur
    # veranderen de uitkomst niet (zie self-test onderaan).
    earlier = [t for t, _ in parsed if t < target_dt]
    if not earlier:
        return None, None, 1.0
    end = max(earlier) + timedelta(hours=1)
    target_hour = target_dt.hour
    ttype = dagtype(target_dt)
    t_weekendish = ttype in ("weekend", "feestdag")

    short_days = 14 if t_weekendish else 7
    lo_short = end - timedelta(days=short_days)
    lo_long = end - timedelta(days=V4_LONG_DAYS)

    short_vals: list[float] = []
    long_vals: list[float] = []
    for t, price in parsed:
        if t >= end or t.hour != target_hour:
            continue
        if ttype == "werkdag" and is_crossborder_feestdag(t):
            continue
        if t >= lo_short and dagtype(t) == ttype:
            short_vals.append(price)
        if t >= lo_long and (dagtype(t) in ("weekend", "feestdag")) == t_weekendish:
            long_vals.append(price)

    def _daymean(days_back: int):
        lo = end - timedelta(days=days_back)
        vals = [p for t, p in parsed if lo <= t < end]
        return sum(vals) / len(vals) if vals else None

    recent, longer = _daymean(V4_TREND_SHORT), _daymean(V4_TREND_LONG)
    ratio = 1.0
    if recent is not None and longer is not None and abs(longer) > 5:
        ratio = min(V4_TREND_CLIP[1], max(V4_TREND_CLIP[0], recent / longer))

    ms = _median(short_vals) if short_vals else None
    ml = _median(long_vals) if long_vals else None
    return ms, ml, ratio


def compute_baseline(target_dt: datetime, history: list[dict]) -> Optional[float]:
    """Niveauschatter v4: gewogen korte + lange mediaan, met gedempte trendfactor."""
    ms, ml, ratio = _v4_parts(target_dt, history)
    if ms is None and ml is None:
        return None
    if ms is None:
        base = ml
    elif ml is None:
        base = ms
    else:
        base = V4_SHORT_WEIGHT * ms + (1.0 - V4_SHORT_WEIGHT) * ml
    return base * (ratio ** V4_TREND_POWER)


# ---- v4: bodem onder de niet-lineaire oversupply-correctie ----
# De correctie is kwadratisch en had geen ondergrens. Bij een uurlijkse zonratio
# van 3 of hoger (komt voor rond zonsopgang en na zware bewolking) levert dat
# tientallen minpunten op, en met POINT_WEIGHT 0,03 kantelt de voorspelling dan
# door nul heen. In de backtest 2021-2026 is dit veruit de grootste bron van
# fouten in het oversupply-regime (MAE 136 tegen 39 voor de kale baseline).
NONLINEAR_FLOOR: Optional[float] = -3.0


# ---- v4: bandbreedte ----
# De relatieve band (10% + 2%/dag + 1%/punt) dekte 36-53% van de werkelijke
# prijzen, terwijl bezoekers hem als "hier ligt de prijs" lezen. Een band van
# BAND_ABS + BAND_REL x |voorspelling| dekt op dezelfde data 80%.
BAND_ABS = 17.0               # EUR/MWh  (80%-dekking gemeten op de replay mei-aug 2026)
BAND_REL = 0.25


def _median(values: list[float]) -> float:
    s = sorted(values)
    n = len(s)
    mid = n // 2
    return s[mid] if n % 2 else (s[mid - 1] + s[mid]) / 2


# ---- Factor 2: Windproductie ----

def factor_wind(wind_ms: float) -> FactorScore:
    """wind_ms: gemiddelde windsnelheid op 100m hoogte (m/s)."""
    if wind_ms < 4:
        pts, reason = +3, f"windstil ({wind_ms:.1f} m/s)"
    elif wind_ms < 8:
        pts, reason = +1, f"zwakke wind ({wind_ms:.1f} m/s)"
    elif wind_ms < 12:
        pts, reason = 0, f"normaal ({wind_ms:.1f} m/s)"
    elif wind_ms < 16:
        pts, reason = -2, f"stevige wind ({wind_ms:.1f} m/s)"
    else:
        pts, reason = -3, f"storm ({wind_ms:.1f} m/s)"
    return FactorScore("wind", pts, reason)


# ---- Factor 4: Gasprijs (TTF) ----

def factor_gas(ttf_ratio: float) -> FactorScore:
    """ttf_ratio: huidige TTF / 30-dagen gemiddelde TTF."""
    if ttf_ratio < 0.70:
        pts, reason = -2, f"gas goedkoop ({ttf_ratio*100:.0f}% van 30d gem.)"
    elif ttf_ratio < 0.90:
        pts, reason = -1, f"gas iets goedkoper ({ttf_ratio*100:.0f}%)"
    elif ttf_ratio <= 1.10:
        pts, reason = 0, f"normaal ({ttf_ratio*100:.0f}%)"
    elif ttf_ratio <= 1.30:
        pts, reason = +1, f"gas iets duurder ({ttf_ratio*100:.0f}%)"
    else:
        pts, reason = +2, f"gas duur ({ttf_ratio*100:.0f}%)"
    return FactorScore("gas", pts, reason)


# ---- Factor 5: Type dag ----
# v1.3: werkdag-bonus van +1 naar 0. De baseline filtert al op dagtype, dus
# een expliciete +1 voor werkdagen telde dubbel — een belangrijke oorzaak
# van de bias in backtest v1. Weekend en feestdag houden hun negatieve
# gewicht omdat de baseline-window voor zaterdag/zondag/feestdag mager is
# (1-2 datapunten in 7 dagen) en daar de factor nog corrigerende waarde heeft.
#
# v1.7: ook cross-border feestdagen (EU-feestdag, NL open) krijgen -2 punten.
# Op die dagen is de effectieve marktprijs structureel lager door verminderde
# buurland-vraag én exportoverschot dat op het NL net drukt.

def factor_dagtype(dt: datetime) -> FactorScore:
    if is_feestdag(dt):
        return FactorScore("dagtype", -2, "NL feestdag")
    if is_crossborder_feestdag(dt):
        return FactorScore("dagtype", -2, "EU-feestdag (NL open, buurlanden vrij)")
    wd = dt.weekday()
    if wd == 6:
        return FactorScore("dagtype", -2, "zondag")
    if wd == 5:
        return FactorScore("dagtype", -1, "zaterdag")
    return FactorScore("dagtype", 0, "werkdag")


# ---- Factor 7: Vorige dag (v1.8) ----
# Dagelijkse day-ahead prijzen vertonen sterke autocorrelatie: een dag met hoge
# prijzen wordt vaak gevolgd door een dag met relatief hoge prijzen (aanhoudend
# weerregime, gasprijsniveau, marktomstandigheden veranderen niet van dag op dag).
#
# Deze factor benut de bekende D+1-prijzen (gepubliceerd ~14:00) als signaal voor
# D+2, het eerste te voorspellen uur. Voor D+3 en verder ontbreken de vorige-dag-
# prijzen en geeft de factor 0 (neutraal).
#
# Werkwijze per te voorspellen uur H op dag D+2:
#   1. Zoek de werkelijke prijs van D+1 op datzelfde uur H  → prior_price
#   2. Bereken de historische baseline voor dat uur op D+1  → prior_baseline
#      (= gemiddelde van dezelfde dag/uur-combinatie in de voorgaande 7-14 dagen,
#       identiek aan hoe compute_baseline() normaal werkt)
#   3. ratio = prior_price / prior_baseline
#   4. Sla de ratio om in ±1 of ±2 punten
#
# Rationale voor de drempelkeuze (zelfde stijl als factor_gas):
#   ratio < 0.70 → de voorgaande dag was structureel goedkoop      → -2
#   ratio < 0.90 → iets goedkoper                                  → -1
#   ratio ≤ 1.10 → normaal                                         →  0
#   ratio ≤ 1.30 → iets duurder                                    → +1
#   ratio > 1.30 → structureel duur                                → +2
#
# Effect op de voorspelling (POINT_WEIGHT = 0.02):
#   max +2 punten → +4% op baseline  (bv. 30 EUR/MWh → 31.20 EUR/MWh)
#   max -2 punten → -4% op baseline
# Dit is bewust conservatief: de autocorrelatie is sterk maar niet volledig,
# en het model mag de historische baseline niet te ver overrulen.

def factor_vorige_dag(prior_ratio: Optional[float]) -> FactorScore:
    """
    prior_ratio: (prijs voorgaande dag uur H) / (baseline voorgaande dag uur H).
    None als de voorgaande-dag-prijs niet beschikbaar is (D+3 en verder).
    """
    if prior_ratio is None:
        return FactorScore("vorige_dag", 0, "niet beschikbaar (>1 dag vooruit)")
    if prior_ratio < 0.70:
        pts, reason = -2, f"vorige dag goedkoop ({prior_ratio:.2f}× baseline)"
    elif prior_ratio < 0.90:
        pts, reason = -1, f"vorige dag iets goedkoper ({prior_ratio:.2f}×)"
    elif prior_ratio <= 1.10:
        pts, reason = 0, f"vorige dag normaal ({prior_ratio:.2f}×)"
    elif prior_ratio <= 1.30:
        pts, reason = +1, f"vorige dag duurder ({prior_ratio:.2f}×)"
    else:
        pts, reason = +2, f"vorige dag duur ({prior_ratio:.2f}×)"
    return FactorScore("vorige_dag", pts, reason)


# ---- Regime detectie (v1.7 sectie 5) ----

def detect_regime(solar_ratio: float, wind_ms: float, temp_c: float, dt: datetime) -> str:
    """
    Detecteer marktregime voor een uur op basis van zon, wind en temperatuur.

    Regime 3 (Schaarste/Dunkelflaute): alle drie drempels gelijktijdig overschreden.
      solar < 60% EN wind < 5 m/s EN temp < 8°C — gasprijs bepaalt de markt.
    Regime 2 (Oversupply): sterke hernieuwbare productie + lage vraag.
      - Zon-trigger: solar > 140% EN uur 8-18  (v1.12: daglichturen; v1.13:
        verkleind tot 8-18h omdat uren 19-20h juist HOGE avondprijzen hebben
        door ramp-up vraag na zonsondergang — bias was −15 tot −22 EUR/MWh).
      - Wind-trigger: wind > 14 m/s AND (weekend/feestdag/warm) 24/7  (v1.12:
        drempel verhoogd van 12→14 m/s om fout-positieven te verminderen).
    Regime 1 (Normaal): alles overig.
    Regime 4 (Transitie): vereist Δ-weersverwachting als input — nog niet geïmplementeerd.

    v1.12: backtest (mrt-mei 2026): zon-trigger beperkt tot 7-20h, winddrempel 14 m/s.
    v1.13: zon-trigger verder ingeperkt naar 8-18h. Backtest toonde −15 tot −22 EUR/MWh
    bias op uren 19-20h (hoge avondprijzen, kortere baseline trok voorspelling te laag).
    """
    is_low_demand = dt.weekday() >= 5 or is_feestdag(dt) or temp_c > 10.0

    # Schaarste: lage zon + windstil + koud
    if solar_ratio < 0.60 and wind_ms < 5.0 and temp_c < 8.0:
        return REGIME_SCARCITY

    # v3.2 (#71): zomerse schaarste — windstille hitte tijdens de avondramp.
    # De 8°C-ondergrens hierboven maakt de winter-detectie blind voor hittegolven
    # (backtest juni 2026: pieken tot 578 EUR/MWh op 20-21u, voorspelling 78-122
    # te laag). Trigger: zomermaand + avondramp-uur + windstil + heet. Vóór de
    # oversupply-checks, zodat een zonnige hittedag om 18u niet als oversupply
    # wordt gelabeld terwijl de ramp al begint. Achter een aparte flag (default
    # UIT) omdat een regime-wissel ook labels in log/UI raakt; run_forecast en
    # backtest zetten hem expliciet aan (zelfde uitrolpad als v3.0/v3.1).
    if (ENABLE_SUMMER_SCARCITY_REGIME
            and dt.month in SUMMER_SCARCITY_MONTHS
            and SUMMER_SCARCITY_HOURS[0] <= dt.hour <= SUMMER_SCARCITY_HOURS[1]
            and wind_ms < SUMMER_SCARCITY_WIND_MAX
            and temp_c > SUMMER_SCARCITY_TEMP_MIN):
        return REGIME_SCARCITY_SUMMER

    # Oversupply zon: alleen tijdens daglichturen (zon heeft 's nachts geen effect)
    if solar_ratio > 1.40 and 8 <= dt.hour <= 18 and is_low_demand:  # v1.13: 8-18h
        return REGIME_OVERSUPPLY

    # Oversupply wind: geldt 24/7, maar hogere drempel (14 m/s) om fout-positieven
    # te beperken — wind bij 12-13 m/s verhoogt weliswaar productie maar duwt
    # nacht-prijzen in NL zelden negatief.
    if wind_ms > 14.0 and is_low_demand:
        return REGIME_OVERSUPPLY

    return REGIME_NORMAL


# ---- Factor 8: Niet-lineaire oversupply correctie (v1.7 sectie 8) ----
# De lineaire factoren zon (-3 max) en wind (-3 max) onderschatten extreme events.
# Bij solar_ratio = 2.0 of wind = 20 m/s drukt de markt de prijs exponentieel omlaag.
# Deze correctie is ALLEEN actief in REGIME_OVERSUPPLY; in andere regimes 0.
#
# Formule (kwadratisch):
#   solar_penalty = -(solar_ratio - 1.3)² × 14   [punten] (only if > 1.3)
#   wind_penalty  = -(wind_ms - 16)² × 0.25       [punten] (only if > 16 m/s)
#
# Effect op de voorspelling (POINT_WEIGHT = 0.015):
#   solar_ratio = 1.4 → solar_penalty = -(0.1)² × 14 = -0.14 → 0 pt
#   solar_ratio = 1.5 → solar_penalty = -(0.2)² × 14 = -0.56 → -1 pt → -1.5% baseline
#   solar_ratio = 1.8 → solar_penalty = -(0.5)² × 14 = -3.5  → -4 pt → -6% baseline
#   solar_ratio = 2.0 → solar_penalty = -(0.7)² × 14 = -6.86 → -7 pt → -10% baseline
#   solar_ratio = 2.5 → solar_penalty = -(1.2)² × 14 = -20.2 → -20 pt → -30% baseline
#   wind_ms = 20     → wind_penalty  = -(4)² × 0.25   = -4.0  → -4 pt → -6% baseline
#
# v1.10: multiplier zon 8→14 na backtest die toonde dat oversupply-bias +18.8 EUR/MWh
# was; de eerdere correctie was te klein om extreem zonnige voorjaarsdagen te vangen.
# v1.12: drempel zon 1.5→1.3 zodat de correctie al actief is voor typische oversupply
# (solar_ratio 1.4-1.8). Backtest toonde dat correctie bij drempel 1.5 pas kickte bij
# solar_ratio > 1.5, terwijl de trigger al 1.4 is. Nu actief voor vrijwel alle
# oversupply-uren.

def nonlinear_correction(solar_ratio: float, wind_ms: float, regime: str) -> FactorScore:
    """Niet-lineaire correctie voor extreme oversupply (v1.7 sectie 8, v1.10, v1.12)."""
    if regime != REGIME_OVERSUPPLY:
        return FactorScore("nonlinear", 0, "n.v.t.")

    solar_extra = -(max(0.0, solar_ratio - 1.3) ** 2) * 14.0  # v1.12: drempel 1.5→1.3
    wind_extra  = -(max(0.0, wind_ms - 16.0) ** 2) * 0.25
    total_float = solar_extra + wind_extra
    if NONLINEAR_FLOOR is not None:
        total_float = max(total_float, NONLINEAR_FLOOR)
    pts = round(total_float)

    parts = []
    if solar_extra < -0.05:
        parts.append(f"zon {solar_extra:.1f}p")
    if wind_extra < -0.05:
        parts.append(f"wind {wind_extra:.1f}p")
    reason = "oversupply niet-lineair: " + (", ".join(parts) if parts else "grensgeval")
    return FactorScore("nonlinear", pts, reason)


# ---- Factor 10: Schaarste-amplifier (v3.1) ----
# Spiegelbeeld van de niet-lineaire oversupply-correctie (factor 8), maar OMHOOG.
# Achtergrond: backtest winter 2024/25 toonde dat het model tijdens Dunkelflaute
# (REGIME_SCARCITY: weinig zon + windstil + koud) de prijspieken structureel met
# ~-43 tot -48 EUR/MWh ONDERschat. De lineaire factoren zon (+3 max) en wind (+3 max)
# vangen de exponentiele opwaartse prijsdruk niet: bij windstil + koud zet gas de
# marginale prijs en schiet die niet-lineair omhoog. De seizoensfactor v3.0 loste dit
# niet op (die trekt het niveau juist omlaag).
#
# Deze correctie is STRIKT beperkt tot REGIME_SCARCITY; in elk ander regime geeft hij
# 0 punten. Daardoor kan het dominante normaal-regime (>89% van de uren) per definitie
# niet verslechteren. De factor staat bovendien standaard NIET in ENABLED_FACTORS, dus
# de live-voorspelling verandert pas nadat een backtest de waarde bevestigt en
# run_forecast hem expliciet aanzet (zelfde uitrolpad als de seizoensfactor v3.0).
#
# Severity (kwadratisch, mirror van factor 8) uit de drie regime-drempels:
#   wind_term  = (5.0 - wind_ms)^2  * K_WIND    [windstil is de bepalende driver]
#   cold_term  = (8.0 - temp_c)^2   * K_COLD    [koude verhoogt verwarmingsvraag]
#   solar_term = (0.60 - solar)^2   * K_SOLAR   [donker, kleinste bijdrage]
# Gas-hefboom: severity *= (1 + max(0, ttf_ratio - 1) * K_GAS) — duur gas versterkt
# de piek omdat gas in Dunkelflaute de marginale prijs zet.
# Plafond SCARCITY_MAX_POINTS voorkomt runaway bij extreme kou.
#
# Voorbeeld diepe Dunkelflaute (solar 0.30, wind 2 m/s, temp -2C, ttf 1.20):
#   wind  = (3.0)^2 * 0.9  = 8.1
#   cold  = (10.0)^2 * 0.04 = 4.0
#   solar = (0.30)^2 * 6.0 = 0.54
#   severity = 12.64; gas_mult = 1 + 0.20*1.0 = 1.20 -> 15.2 -> +15 punten
#   bij baseline ~90 EUR/MWh: +90 * 15 * 0.03 = +40.5 EUR/MWh (dicht bij de ~45 gap)
# Voorbeeld milde schaarste (solar 0.50, wind 4 m/s, temp 6C, ttf 1.00):
#   wind 0.9 + cold 0.16 + solar 0.06 = 1.12; gas_mult 1.0 -> +1 punt (klein, gewenst)
#
# De multipliers zijn tunables; backtest stelt ze bij via SCARCITY_SCALE (globale knop).
SCARCITY_SCALE      = 1.5    # globale schaal (backtest A/B-knop: --scarcity-scale).
                             # v3.1: 1.5 gekozen na archief-backtest winter 24/25 + 23/24:
                             # MAE-minimum in de zware winter (schaarste-MAE 65->59, bias
                             # -52->-24), normaal-regime ongewijzigd, bias nooit positief.
SCARCITY_K_WIND     = 0.9    # windstil:  (5.0 - wind_ms)^2  * K
SCARCITY_K_COLD     = 0.04   # koud:      (8.0 - temp_c)^2   * K
SCARCITY_K_SOLAR    = 6.0    # donker:    (0.60 - solar)^2   * K
SCARCITY_K_GAS      = 1.0    # gas-hefboom: severity *= (1 + max(0, ttf-1) * K)
SCARCITY_MAX_POINTS = 18     # veiligheidsplafond op de bijdrage in punten


def scarcity_correction(
    solar_ratio: float,
    wind_ms: float,
    temp_c: float,
    ttf_ratio: float,
    regime: str,
) -> FactorScore:
    """Niet-lineaire opwaartse correctie voor Dunkelflaute (v3.1). Mirror van factor 8."""
    if regime != REGIME_SCARCITY:
        return FactorScore("scarcity", 0, "n.v.t.")

    wind_term  = (max(0.0, 5.0 - wind_ms) ** 2) * SCARCITY_K_WIND
    cold_term  = (max(0.0, 8.0 - temp_c) ** 2) * SCARCITY_K_COLD
    solar_term = (max(0.0, 0.60 - solar_ratio) ** 2) * SCARCITY_K_SOLAR
    severity   = wind_term + cold_term + solar_term
    gas_mult   = 1.0 + max(0.0, ttf_ratio - 1.0) * SCARCITY_K_GAS
    total_float = severity * gas_mult * SCARCITY_SCALE
    pts = min(round(total_float), SCARCITY_MAX_POINTS)

    parts = []
    if wind_term > 0.05:
        parts.append(f"windstil +{wind_term:.1f}p")
    if cold_term > 0.05:
        parts.append(f"koud +{cold_term:.1f}p")
    if solar_term > 0.05:
        parts.append(f"donker +{solar_term:.1f}p")
    if gas_mult > 1.001:
        parts.append(f"×{gas_mult:.2f} gas")
    reason = "schaarste-amplifier: " + (", ".join(parts) if parts else "grensgeval")
    return FactorScore("scarcity", pts, reason)


# ---- Factor 11: Zomer-schaarste-amplifier (v3.2, #71) ----
# Zomer-equivalent van de winter-Dunkelflaute-amplifier (factor 10): zelfde ziekte,
# ander seizoen. Achtergrond: de nauwkeurigheids-check over juni 2026 toonde dat het
# model zomerse avondpieken structureel te laag inschat (1 juni piek 321 EUR/MWh,
# 23-24 juni piek 578 EUR/MWh op 20-21u; voorspelling 78-122 EUR/MWh te laag, steeds
# dezelfde kant op). Oorzaak: het winter-schaarste-regime eist temp < 8°C en de
# temperatuurfactor geeft > 26°C bewust 0 punten — er is geen mechanisme dat
# "windstil + heet + avondramp = duur" herkent. De rolling-MOS A/B (5 juli 2026)
# bevestigde dat een fouten-volger dit niet oplost (tekenconsistentie 49%): de piek
# is event-gedreven en moet uit de weer-condities van de doeldag zelf komen.
#
# STRIKT gated op REGIME_SCARCITY_SUMMER (dat zelf achter een flag zit, default UIT);
# in elk ander regime 0 punten -> het normaal-regime kan per definitie niet
# verslechteren. Uitrolpad identiek aan v3.0/v3.1: pas live na backtest-A/B.
#
# Severity (kwadratisch, mirror van factor 10) uit de regime-drempels:
#   wind_term = (WIND_MAX - wind_ms)^2 * K_WIND   [windstil is de bepalende driver]
#   heat_term = (temp_c - TEMP_MIN)^2  * K_HEAT   [hitte verhoogt (airco-)vraag]
# Ramp-gewicht per uur: de piek zit op 20-21u (live MAE 142/121), de schouders
# ervoor en erna wegen minder mee. Gas-hefboom als bij winter: bij weinig wind en
# geen zon zet gas de marginale avondprijs.
#
# Afstelling v2 (5 juli 2026, na Z0/Z1-backtest-diagnose op juni 2026):
#   - TEMP_MIN 23 -> 20: de piekdagen 1 en 23 juni (gat +115 resp. +430 EUR/MWh
#     op 20u) hadden daggemiddelden in de band 18-23 °C en triggerden NIET;
#     de heat_term blijft bij 20-23 °C vrijwel nul, dus dit verruimt vooral
#     de trigger — de kracht blijft uit de windterm komen.
#   - K_WIND 0.9 -> 1.5: bij de wél getriggerde juni-uren was de gemiddelde
#     correctie +11,4 EUR/MWh tegen een gemiddeld gat van +96,6 (0 van 120 uren
#     bereikte het plafond). De windterm was te vlak voor wind 2,5-4 m/s.
#   Z5-run (koele zomer 2025) bewaakt dat de ruimere trigger niet te los staat.
#
# Voorbeeld stevige hittegolf-avond (wind 3 m/s, temp 26C, 20u, ttf 1.0):
#   wind = (2.0)^2 * 1.5 = 6.0;  heat = (6.0)^2 * 0.10 = 3.6
#   severity = 9.6 * ramp 1.0 = 9.6 -> +10 punten -> +30% op de baseline
# Randgeval (wind 3.5, temp 22, 20u): 3.4 + 0.4 = 3.8 -> +4 punten (mild, gewenst)
# Extreem (wind 2, temp 27, 20u): 13.5 + 4.9 = 18.4 -> plafond +18 -> +54%.
# Bewust conservatief: een 578-piek wordt zo niet geraakt, wel gesignaleerd —
# het doel is het risico op tijd zien, niet de piek millimeter-precies voorspellen.
ENABLE_SUMMER_SCARCITY_REGIME = True
SUMMER_SCARCITY_MONTHS   = (5, 6, 7, 8, 9)  # mei t/m september
SUMMER_SCARCITY_HOURS    = (18, 22)  # avondramp (inclusief grenzen)
SUMMER_SCARCITY_WIND_MAX = 5.0       # m/s — zelfde windstil-drempel als winter
SUMMER_SCARCITY_TEMP_MIN = 20.0      # °C daggemiddelde (v2: was 23, zie boven)
SUMMER_SCARCITY_SCALE    = 1.0       # globale schaal (backtest A/B-knop)
SUMMER_K_WIND            = 1.5       # windstil: (WIND_MAX - wind)^2 * K (v2: was 0.9)
SUMMER_K_HEAT            = 0.10      # heet:     (temp - TEMP_MIN)^2 * K
SUMMER_K_GAS             = 1.0       # gas-hefboom: severity *= (1 + max(0, ttf-1) * K)
SUMMER_RAMP_WEIGHT       = {18: 0.5, 19: 0.8, 20: 1.0, 21: 1.0, 22: 0.7}
SUMMER_SCARCITY_MAX_POINTS = 18      # veiligheidsplafond, zelfde als winter


def summer_scarcity_correction(
    wind_ms: float,
    temp_c: float,
    ttf_ratio: float,
    regime: str,
    hour: int,
) -> FactorScore:
    """Niet-lineaire opwaartse correctie voor zomerse avondschaarste (v3.2, #71)."""
    if regime != REGIME_SCARCITY_SUMMER:
        return FactorScore("zomerschaarste", 0, "n.v.t.")

    wind_term = (max(0.0, SUMMER_SCARCITY_WIND_MAX - wind_ms) ** 2) * SUMMER_K_WIND
    heat_term = (max(0.0, temp_c - SUMMER_SCARCITY_TEMP_MIN) ** 2) * SUMMER_K_HEAT
    ramp      = SUMMER_RAMP_WEIGHT.get(hour, 0.0)
    severity  = (wind_term + heat_term) * ramp
    gas_mult  = 1.0 + max(0.0, ttf_ratio - 1.0) * SUMMER_K_GAS
    total_float = severity * gas_mult * SUMMER_SCARCITY_SCALE
    pts = min(round(total_float), SUMMER_SCARCITY_MAX_POINTS)

    parts = []
    if wind_term > 0.05:
        parts.append(f"windstil +{wind_term:.1f}p")
    if heat_term > 0.05:
        parts.append(f"hitte +{heat_term:.1f}p")
    if ramp != 1.0:
        parts.append(f"ramp ×{ramp:.1f}")
    if gas_mult > 1.001:
        parts.append(f"×{gas_mult:.2f} gas")
    reason = "zomerschaarste-amplifier: " + (", ".join(parts) if parts else "grensgeval")
    return FactorScore("zomerschaarste", pts, reason)


# ---- Extreme event probabiliteit (v1.7 sectie 9) ----

def calc_extreme_event_prob(solar_ratio: float, wind_ms: float, regime: str) -> float:
    """
    Kans op negatieve EPEX-prijs (0..0.95) bij extreme oversupply (v1.7 sectie 9).

    Logistische functie op severity = max(solar_ratio/1.4, wind_ms/12).
    Drempel: severity 1.2 → P ≈ 50%  (solar ≈ 1.68 of wind ≈ 14.4 m/s).
    Alleen zinvol in REGIME_OVERSUPPLY; anders 0.0.
    """
    if regime != REGIME_OVERSUPPLY:
        return 0.0
    severity = max(
        solar_ratio / 1.4 if solar_ratio > 1.4 else 0.0,
        wind_ms / 12.0 if wind_ms > 12.0 else 0.0,
    )
    if severity <= 0.0:
        return 0.0
    x = 2.5 * (severity - 1.2)
    p = 1.0 / (1.0 + math.exp(-x))
    return round(min(p, 0.95), 3)


# ---- Hoofdfunctie: één forecast ----

def forecast_one(
    target_dt: datetime,
    history: list[dict],
    shortwave_ratio: float,
    wind_ms: float,
    temp_c: float,
    ttf_ratio: float,
    days_ahead: int,
    prior_day_price: Optional[float] = None,
) -> Optional[Forecast]:
    """
    Voorspel de prijs voor een specifiek toekomstig uur.

    prior_day_price: bekende day-ahead prijs van de voorgaande dag op hetzelfde
        uur (EUR/MWh). Alleen beschikbaar voor D+2 (eerste voorspeldag), waarbij
        de D+1-prijzen al gepubliceerd zijn. Geef None door voor D+3 en verder.

    Return: Forecast object, of None als baseline niet bepaald kon worden.
    """
    regime = detect_regime(shortwave_ratio, wind_ms, temp_c, target_dt)
    baseline = compute_baseline(target_dt, history)
    if baseline is None:
        return None

    # Factor 7: vorige dag — normaliseer de prior_price op zijn eigen baseline.
    prior_ratio: Optional[float] = None
    if prior_day_price is not None:
        prior_dt = target_dt - timedelta(days=1)
        prior_baseline = compute_baseline(prior_dt, history)
        if prior_baseline and prior_baseline != 0:
            prior_ratio = prior_day_price / prior_baseline

    factors = [
        factor_wind(wind_ms),
        factor_gas(ttf_ratio),
        factor_dagtype(target_dt),
        factor_vorige_dag(prior_ratio),
        nonlinear_correction(shortwave_ratio, wind_ms, regime),  # v1.7
        scarcity_correction(shortwave_ratio, wind_ms, temp_c, ttf_ratio, regime),  # v3.1
        summer_scarcity_correction(wind_ms, temp_c, ttf_ratio, regime,
                                   target_dt.hour),              # v3.2 #71
    ]

    # v1.6: zondag-boost. Op zondag telt wind ZWAARDER (×ZONDAG_BOOST)
    # omdat de basisvraag laag is en weersinvloed de prijs sterker beweegt.
    # We vervangen de FactorScore-objects zodat de boost zichtbaar blijft in
    # de uitleg (×N erbij in `reason`-string).
    if target_dt.weekday() == 6:  # zondag
        boosted = []
        for f in factors:
            if f.name == "wind":
                boosted.append(FactorScore(
                    name=f.name,
                    points=f.points * ZONDAG_BOOST,
                    reason=f"{f.reason} ×{ZONDAG_BOOST} (zondag)",
                ))
            else:
                boosted.append(f)
        factors = boosted

    total = sum(f.points for f in factors if f.name in ENABLED_FACTORS)
    predicted = baseline * (1 + total * POINT_WEIGHT)
    band_half = BAND_ABS + BAND_REL * abs(predicted)
    unc = band_half / abs(predicted) if abs(predicted) > 1e-6 else 1.0
    ep = calc_extreme_event_prob(shortwave_ratio, wind_ms, regime)  # v1.7

    return Forecast(
        target_iso=target_dt.isoformat(),
        baseline=round(baseline, 2),
        factors=factors,
        total_points=total,
        predicted=round(predicted, 2),
        uncertainty_pct=round(unc, 4),
        days_ahead=days_ahead,
        regime=regime,
        extreme_event_prob=ep,
        band_half=band_half,
    )
