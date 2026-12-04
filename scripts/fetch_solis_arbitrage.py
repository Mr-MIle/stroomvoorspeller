#!/usr/bin/env python3
"""
Bereken per dag wat de thuisbatterij + zon doen en schrijf naar
public/data/arbitrage.json. Voedt het dashboard met vier cijfers:
verbruikt, wat het kostte (mét en zonder batterij), hoeveel de batterij
leverde, en wat arbitrage (terugleveren in dure uren) opbracht.

Rekenmodel (met Emile vastgelegd):
  - Verbruik = homeLoadTodayEnergy (hele huis).
  - Kosten ACTUEEL = inkoop x consumentenprijs - teruglevering x kale EPEX.
  - Kosten ZONDER batterij/zon = verbruik x consumentenprijs (alles van net).
  - Besparing = zonder - actueel.
  - Laden uit zon = GRATIS (eur 0), apart gemeld. Laden uit net = import boven
    huisverbruik dat samenvalt met laden.
  - Laden uit net (22-06u) = consumentenprijs (zit ook in inkoop).
  - Ontladen naar huis = vermeden inkoop (waarde = consumentenprijs).
  - Ontladen naar net (valt samen met net-export) = inkomsten tegen de
    terugleverprijs.
  consumentenprijs = (epex + opslag + energiebelasting) x btw.
  terugleverprijs  = t/m 2026 (saldering): (EPEX + energiebelasting) x btw
    + teruglever-opslag van de aanbieder; 0 bij methode 'jaaroverschot' (Tibber).
    Vanaf 2027: kale EPEX + opslag. Gecontroleerd met de Tibber-factuur van
    17-31 okt 2026. Grid Rewards (Tibber) uit grid-rewards.json, per factuur-
    periode gelijk over de dagen verdeeld, tellen als batterij-opbrengst.
    Min eventuele extra terugleverkosten SOLIS_FEEDIN_COST, standaard 0.
  Aanbieder per dag volgt SUPPLIER_SCHEDULE (Frank tot 17 okt 2026, daarna Tibber), met
  eventuele afwijkingen van Emiles eigen contract (Frank: terugleverkosten 1,27 ct incl.
  btw, gecontroleerd met de eindafrekening 13-10-2025 t/m 17-10-2026).
  Net-tellers per meetinterval gesaldeerd (SOLIS_NET_INTERVAL, standaard aan): Solis
  telt gelijktijdige afname en teruglevering (per fase) die de slimme meter wegstreept.
  Prijzen per kwartier waar energy-charts die heeft, anders per uur.

Draait in een GitHub Action. Sleutels uit env SOLIS_KEY_ID / SOLIS_KEY_SECRET.

Gebruik:
  python scripts/fetch_solis_arbitrage.py            # gisteren (NL-tijd)
  python scripts/fetch_solis_arbitrage.py 2026-06-21 # specifieke dag
  python scripts/fetch_solis_arbitrage.py 2026-06-09 2026-06-22 # backfill bereik
"""
import hashlib
import hmac
import base64
import http.client
import json
import os
import sys
import time
import urllib.request
import urllib.error
import urllib.parse
from datetime import datetime, timezone, timedelta
from pathlib import Path

# ---------------------------------------------------------------- configuratie
KEY_ID = os.environ["SOLIS_KEY_ID"].strip()
KEY_SECRET = os.environ["SOLIS_KEY_SECRET"].strip().encode()
BASE = os.environ.get("SOLIS_BASE", "https://www.soliscloud.com:13333").rstrip("/")

SUPPLIER_ID = os.environ.get("SOLIS_SUPPLIER_ID", "").strip()  # forceert één aanbieder
# Aanbieder per periode (vanaf-datum, id in config.json); daarvoor geldt de eerste.
# Derde veld: afwijkingen van Emiles eigen contract op het config-tarief.
# Frank: Emile had geen "Slim terugleveren" aangevinkt. Dan rekent Frank over elke
# teruggeleverde kWh een verkoopvergoeding van 1,2705 ct incl. btw (1,05 ct excl.) in plaats
# van de +1,82 ct uit config.json (eindafrekening 2 dec 2026, regel "Inkoopvergoeding
# (teruglevering)", alle 8 periodes van 13-10-2025 t/m 17-10-2026).
SUPPLIER_SCHEDULE = [
    ("2000-01-01", "frank", {"feedin_markup": -0.012705, "feedin_method": "bijbetaling"}),
    ("2026-10-17", "tibber", {}),
]
NET_INTERVAL = os.environ.get("SOLIS_NET_INTERVAL", "1") != "0"  # afname/teruglevering per interval salderen
SALDERING_END = os.environ.get("SOLIS_SALDERING_END", "2027-01-01")  # eerste dag zonder
FEEDIN_COST = float(os.environ.get("SOLIS_FEEDIN_COST", "0"))  # terugleverkosten EUR/kWh
BATTERY_KWH = float(os.environ.get("SOLIS_BATTERY_KWH", "25"))  # capaciteit bij 100% laadniveau
TIMEOUT = float(os.environ.get("SOLIS_TIMEOUT", "60"))         # seconden per HTTP-poging
RETRIES = int(os.environ.get("SOLIS_RETRIES", "4"))            # pogingen per API-aanroep
CATCHUP_DAYS = int(os.environ.get("SOLIS_CATCHUP_DAYS", "5"))  # dagen terugkijken op gaten

ROOT = Path(__file__).resolve().parents[1]          # .../02-code
PRICES_FILE = ROOT / "public" / "data" / "prices.json"
CONFIG_FILE = ROOT / "public" / "data" / "config.json"
OUT_FILE = ROOT / "public" / "data" / "arbitrage.json"
GRID_REWARDS_FILE = ROOT / "public" / "data" / "grid-rewards.json"


# ----------------------------------------------------------------- API-helpers
def _md5_b64(body: bytes) -> str:
    return base64.b64encode(hashlib.md5(body).digest()).decode()


RETRY_CODES = {408, 425, 429, 500, 502, 503, 504}


def call(path: str, payload: dict) -> dict:
    """POST naar de Solis-API met herhaalpogingen.

    De Solis-cloud is regelmatig traag of laat de verbinding vallen; een enkele
    time-out mag de hele run niet slopen. Elke poging krijgt een verse Date-header
    en handtekening (die zijn tijdgebonden, dus hergebruiken mag niet).
    """
    body = json.dumps(payload).encode()
    content_md5 = _md5_b64(body)
    content_type = "application/json"

    for attempt in range(1, RETRIES + 1):
        date = datetime.now(timezone.utc).strftime("%a, %d %b %Y %H:%M:%S GMT")
        string_to_sign = f"POST\n{content_md5}\n{content_type}\n{date}\n{path}"
        sign = base64.b64encode(
            hmac.new(KEY_SECRET, string_to_sign.encode(), hashlib.sha1).digest()
        ).decode()
        headers = {
            "Content-MD5": content_md5,
            "Content-Type": content_type,
            "Date": date,
            "Authorization": f"API {KEY_ID}:{sign}",
        }
        req = urllib.request.Request(BASE + path, data=body, method="POST", headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
                return json.loads(r.read().decode())
        except urllib.error.HTTPError as exc:
            if exc.code not in RETRY_CODES or attempt == RETRIES:
                raise
            reason = f"HTTP {exc.code}"
        except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError) as exc:
            if attempt == RETRIES:
                raise
            reason = f"{type(exc).__name__}: {exc}"
        wait = 5 * 2 ** (attempt - 1)          # 5, 10, 20 seconden
        print(f"[poging {attempt}/{RETRIES}] {path} mislukt ({reason}) - opnieuw over {wait}s.",
              file=sys.stderr)
        time.sleep(wait)
    raise RuntimeError(f"{path}: geen antwoord na {RETRIES} pogingen.")


# ------------------------------------------------------------------ tijdhulpen
def amsterdam_offset(now_utc: datetime) -> timedelta:
    """Zomertijd (+2) of wintertijd (+1) voor Europe/Amsterdam, zonder tzdata."""
    year = now_utc.year
    march = datetime(year, 3, 31, 1, 0, tzinfo=timezone.utc)
    while march.weekday() != 6:
        march -= timedelta(days=1)
    october = datetime(year, 10, 31, 1, 0, tzinfo=timezone.utc)
    while october.weekday() != 6:
        october -= timedelta(days=1)
    return timedelta(hours=2) if march <= now_utc < october else timedelta(hours=1)


# ----------------------------------------------------------------- kernlogica
def get_inverter():
    """Eerste station -> eerste omvormer (id, sn)."""
    st = call("/v1/api/userStationList", {"pageNo": 1, "pageSize": 100})
    recs = st["data"]["page"]["records"]
    if not recs:
        raise RuntimeError("Geen stations gevonden onder dit account.")
    sid = str(recs[0]["id"])
    inv = call("/v1/api/inverterList", {"pageNo": 1, "pageSize": 100, "stationId": sid})
    irecs = inv["data"]["page"]["records"]
    if not irecs:
        raise RuntimeError(f"Geen omvormer gevonden voor station {sid}.")
    return str(irecs[0]["id"]), irecs[0].get("sn")


def load_prices() -> dict:
    """ISO-uur ('YYYY-MM-DDTHH') -> EPEX-prijs in EUR/kWh."""
    d = json.loads(PRICES_FILE.read_text())
    out = {}
    for e in d.get("prices", []):
        t = e.get("time", "")
        if t and e.get("price") is not None:
            out[t[:13]] = e["price"] / 1000.0   # EUR/MWh -> EUR/kWh
    return out


ENERGY_CHARTS_URL = "https://api.energy-charts.info/price"


def fetch_history_prices(start: str, end: str) -> dict:
    """Historische uur-EPEX (EUR/kWh) uit energy-charts voor [start, end] (incl.).

    prices.json is rollend (~16 dagen), dus backfill-dagen daarbuiten hebben anders
    geen prijs en worden door process_day overgeslagen (price_coverage < 0.5). Deze
    achtervang vult dat gat. Geen API-key. energy-charts geeft kwartierwaarden in
    EUR/MWh op UTC-tijd; we middelen per uur en zetten om naar Amsterdam-lokale
    uursleutels 'YYYY-MM-DDTHH', zodat ze matchen met load_prices/compute_day.
    Daarnaast kwartiersleutels 'YYYY-MM-DDTHH:MM'; price_at gebruikt die als ze er zijn.
    """
    params = urllib.parse.urlencode({"bzn": "NL", "start": start, "end": end})
    req = urllib.request.Request(
        f"{ENERGY_CHARTS_URL}?{params}",
        headers={"User-Agent": "stroomvoorspeller/0.1"},
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    seconds = data.get("unix_seconds", []) or []
    prices = data.get("price", []) or []
    buckets: dict = {}
    quarters: dict = {}
    for ts, pr in zip(seconds, prices):
        if pr is None:
            continue
        utc = datetime.fromtimestamp(int(ts), tz=timezone.utc)
        local = utc + amsterdam_offset(utc)
        key = local.strftime("%Y-%m-%dT%H")
        buckets.setdefault(key, []).append(pr)
        # kwartiersleutel 'YYYY-MM-DDTHH:MM' (sinds okt 2025 levert energy-charts kwartieren)
        qkey = f"{key}:{local.minute // 15 * 15:02d}"
        quarters.setdefault(qkey, []).append(pr)
    out = {k: (sum(v) / len(v)) / 1000.0 for k, v in buckets.items()}
    out.update({k: (sum(v) / len(v)) / 1000.0 for k, v in quarters.items()})
    return out


def price_at(prices: dict, prev: dict, cur: dict):
    """EPEX (EUR/kWh) voor het interval tussen twee meetpunten.

    Het midden van het interval bepaalt het kwartier; is daar geen kwartierprijs
    voor, dan de uurprijs. timeStr is lokale tijd 'YYYY-MM-DD HH:MM:SS'.
    """
    try:
        a = datetime.strptime(prev["timeStr"][:19], "%Y-%m-%d %H:%M:%S")
        b = datetime.strptime(cur["timeStr"][:19], "%Y-%m-%d %H:%M:%S")
        mid = a + (b - a) / 2 if b > a else b
    except (KeyError, ValueError):
        return prices.get(cur["timeStr"][:13].replace(" ", "T"))
    hour = mid.strftime("%Y-%m-%dT%H")
    q = prices.get(f"{hour}:{mid.minute // 15 * 15:02d}")
    return q if q is not None else prices.get(hour)


def supplier_for(day: str):
    """(aanbieder-id, contractafwijkingen) op deze dag (YYYY-MM-DD)."""
    if SUPPLIER_ID:
        return SUPPLIER_ID, {}
    current = SUPPLIER_SCHEDULE[0][1:]
    for start, sid, override in SUPPLIER_SCHEDULE:
        if day >= start:
            current = (sid, override)
    return current


def block_for_year(base: dict, year: int) -> dict:
    """Blok met eventueel klaarstaande regels uit base['per_jaar'] voor dit jaar (nieuwste <= jaar).

    Na de jaarovergang (scripts/jaarovergang.js) staat de regel van het nieuwe jaar op de
    gewone plek; oudere dagen krijgen dan die regel. Voor Tibber maakt dat niet uit: binnen de
    saldering (t/m 2026) telt de teruglever-opslag met methode jaaroverschot toch als 0.
    """
    base = base or {}
    pj = base.get("per_jaar") or {}
    keys = sorted(k for k in pj if k.isdigit() and int(k) <= year)
    if not keys:
        return base
    return {**{k: v for k, v in base.items() if k != "per_jaar"}, **pj[keys[-1]]}


def eb_for_year(cfg: dict, year: int) -> float:
    """Energiebelasting excl. btw van dat jaar: belasting_per_jaar, anders taxes (+ per_jaar)."""
    r = ((cfg.get("belasting_per_jaar") or {}).get("jaren") or {}).get(str(year))
    if r is not None:
        return float(r["eb"])
    return float(block_for_year(cfg["taxes"], year).get("energiebelasting_per_kwh", 0.0))


def load_tariff(day: str):
    """Tarief voor één dag: aanbieder volgens het schema, saldering t/m 2026."""
    sid, override = supplier_for(day)
    cfg = json.loads(CONFIG_FILE.read_text())
    t = cfg["taxes"]
    year = int(day[:4])
    sup = next((s for s in cfg.get("suppliers", []) if s.get("id") == sid), None)
    if sup is None or sup.get("markup_per_kwh") is None:
        raise RuntimeError(f"Aanbieder '{sid}' niet in config.json gevonden.")
    tl = block_for_year(sup.get("teruglevering"), year)
    return {
        "supplier_id": sid,
        "supplier": sup.get("name", sid),
        "markup": sup["markup_per_kwh"],
        "feedin_markup": tl.get("opslag_per_kwh", 0.0),
        "feedin_method": tl.get("methode", ""),
        "saldering": day < SALDERING_END,
        "energiebelasting": eb_for_year(cfg, year),
        "btw": t.get("btw_factor", 1.0),
        "grid_rewards": grid_rewards_for(day, t.get("btw_factor", 1.0)),
        **override,
    }


def grid_rewards_for(day: str, btw: float) -> float:
    """Grid Rewards (Tibber) voor één dag, EUR incl. btw.

    Tibber geeft het bedrag alleen per factuurperiode, niet per dag. GRID_REWARDS_FILE
    bevat de bedragen excl. btw van de facturen; we verdelen ze gelijk over de dagen.
    Btw telt mee: de factuur rekent 21% over het netto totaal, Grid Rewards inbegrepen.
    Dagen zonder factuur krijgen 0 (dus pas na de volgende factuur + backfill gevuld).
    """
    if not GRID_REWARDS_FILE.exists():
        return 0.0
    try:
        periods = json.loads(GRID_REWARDS_FILE.read_text()).get("periodes", [])
    except (ValueError, OSError):
        return 0.0
    for p in periods:
        start, end = p.get("van", ""), p.get("tot", "")
        if start <= day <= end:
            n = (datetime.fromisoformat(end) - datetime.fromisoformat(start)).days + 1
            return float(p.get("eur_excl_btw", 0.0)) * btw / n
    return 0.0


def consumer_price(epex_kwh: float, tar: dict) -> float:
    """Consumentenprijs EUR/kWh = (epex + opslag + energiebelasting) * btw."""
    return (epex_kwh + tar["markup"] + tar["energiebelasting"]) * tar["btw"]


def export_price(epex_kwh: float, tar: dict) -> float:
    """Wat een teruggeleverde kWh oplevert (EUR/kWh), zie de docstring bovenaan.

    Met saldering (t/m 2026) wordt teruglevering van de afname afgetrokken, dus komen
    EPEX en energiebelasting allebei incl. btw terug (Tibber-factuur 17-31 okt 2026:
    één btw-regel over het netto totaal). Een teruglever-opslag met methode
    'jaaroverschot' (Tibber) geldt alleen voor een jaaroverschot; binnen saldering
    heffen inkoop- en verkoopvergoeding elkaar op (zelfde factuur), dus 0.
    """
    markup = tar["feedin_markup"]
    if tar["saldering"]:
        if tar.get("feedin_method") == "jaaroverschot":
            markup = 0.0
        return (epex_kwh + tar["energiebelasting"]) * tar["btw"] + markup - FEEDIN_COST
    return epex_kwh + markup - FEEDIN_COST


def compute_day(points: list, prices: dict, tar: dict, day: str, lots_in=None) -> dict:
    """Reken intervallen door; geeft het dag-record terug.

    Voorraad (FIFO, met Emile vastgelegd):
      - Elke kWh die de batterij instroomt, krijgt een kostprijs op het laadmoment:
        laden uit het net = consumentenprijs op dat moment; laden uit zon = gemiste teruglevering.
      - Elke kWh die uitstroomt, gaat FIFO uit de voorraad en krijgt die kostprijs mee;
        de opbrengst is de prijs op het ontlaadmoment.
      - Gerealiseerde kosten = contante kosten - mutatie van de voorraadwaarde.
        Wat aan het eind nog in de batterij zit, is reserve: die telt niet mee in de totalen.
      - De voorraad kan niet groter zijn dan wat er echt in zit (laadniveau x BATTERY_KWH).
        Het teveel (laad- en omzetverlies, meetverschil) gaat FIFO uit de voorraad als
        verlies; dat is gerealiseerd en telt als kosten van de batterij.
    lots_in: voorraad aan het begin van de dag, lijst van [kWh, kostprijs EUR/kWh].
    """
    pts = sorted(points, key=lambda p: int(p["dataTimestamp"]))

    lots = [[float(k), float(c)] for k, c in (lots_in or [])]
    inv_start = sum(k * c for k, c in lots)
    unknown_kwh = 0.0          # ontladen zonder bekende herkomst (begin van de reeks)
    discharged_cost = 0.0      # FIFO-kostprijs van wat deze dag ontladen is
    solar_inflow = 0.0         # gemiste teruglevering van zonnestroom die de batterij in ging

    def pop(kwh: float):
        """Haal kwh uit de voorraad (FIFO); geef (kostprijs, niet gevonden kWh) terug."""
        cost = 0.0
        rest = kwh
        while rest > 1e-9 and lots:
            k, c = lots[0]
            use = min(k, rest)
            cost += use * c
            rest -= use
            if use >= k - 1e-9:
                lots.pop(0)
            else:
                lots[0][0] = k - use
        return cost, max(0.0, rest)

    def take(kwh: float) -> float:
        """Ontlaad kwh (FIFO); geef de kostprijs ervan terug."""
        nonlocal unknown_kwh
        cost, rest = pop(kwh)
        if rest > 1e-9:
            unknown_kwh += rest
        return cost

    consumption = import_kwh = export_kwh = 0.0
    import_raw = export_raw = 0.0   # zoals Solis ze telt, vóór salderen per interval
    charged = discharged = 0.0
    solar_charged = grid_charged = 0.0
    battery_home = arbitrage_kwh = 0.0
    cash_cost = cost_without = 0.0
    battery_home_value = arbitrage_income = grid_charge_cost = 0.0
    energy_priced = energy_total = 0.0

    def d(cur, prv, key):
        return max(0.0, cur.get(key, 0.0) - prv.get(key, 0.0))

    prev = None
    for p in pts:
        if prev is not None:
            dch = d(p, prev, "batteryTodayChargeEnergy")
            ddis = d(p, prev, "batteryTodayDischargeEnergy")
            dimp = d(p, prev, "gridPurchasedTodayEnergy")
            dsell = d(p, prev, "gridSellTodayEnergy")
            import_raw += dimp
            export_raw += dsell
            if NET_INTERVAL:
                # de slimme meter saldeert over de fasen: wat in hetzelfde interval
                # tegelijk afgenomen en teruggeleverd is, valt tegen elkaar weg
                net = dimp - dsell
                dimp, dsell = max(0.0, net), max(0.0, -net)
            dload = d(p, prev, "homeLoadTodayEnergy")
            charged += dch
            discharged += ddis
            import_kwh += dimp
            export_kwh += dsell
            consumption += dload
            flow = dch + ddis + dimp + dsell + dload
            epex = price_at(prices, prev, p)
            cons = consumer_price(epex, tar) if epex is not None else None
            exp_price = export_price(epex, tar) if epex is not None else 0.0
            # laden: net-stroom boven het huisverbruik die samenvalt met laden = net;
            # de rest is zon (gratis).
            gch = min(dch, max(0.0, dimp - dload))
            # eerst ontladen (FIFO uit de voorraad), dan laden (nieuwe voorraad)
            if ddis > 0:
                discharged_cost += take(ddis)
            if dch > 0:
                if gch > 0:
                    lots.append([gch, cons if cons is not None else 0.0])
                if dch - gch > 1e-9:
                    lots.append([dch - gch, exp_price])
                    solar_inflow += (dch - gch) * exp_price
            if flow:
                energy_total += flow
                if epex is not None:
                    # contante kosten: inkoop tegen consumentenprijs, min ALLE teruglevering
                    # (batterij + losse zonnepanelen) tegen de terugleverprijs.
                    cash_cost += dimp * cons - dsell * exp_price
                    cost_without += dload * cons
                    # batterij-ontlading: deel dat samenvalt met net-export = opbrengst
                    # tegen EPEX; de rest vervangt inkoop (waarde = consumentenprijs).
                    to_grid = min(ddis, dsell)
                    to_home = ddis - to_grid
                    battery_home += to_home
                    arbitrage_kwh += to_grid
                    battery_home_value += to_home * cons
                    arbitrage_income += to_grid * exp_price
                    grid_charged += gch
                    solar_charged += dch - gch
                    grid_charge_cost += gch * cons
                    energy_priced += flow
        prev = p

    soc_start = pts[0].get("batteryCapacitySoc")
    soc_end = pts[-1].get("batteryCapacitySoc")

    # voorraad begrenzen op wat er echt in de batterij zit; het teveel is verlies
    loss_kwh = loss_cost = 0.0
    if isinstance(soc_end, (int, float)) and soc_end > 0 and BATTERY_KWH > 0:
        excess = sum(k for k, _ in lots) - BATTERY_KWH * soc_end / 100.0
        if excess > 1e-6:
            loss_cost, _ = pop(excess)
            loss_kwh = excess

    inv_end = sum(k * c for k, c in lots)
    # Grid Rewards: vergoeding van Tibber voor balanceren met de batterij (incl. btw)
    grid_rewards = tar.get("grid_rewards", 0.0)
    cash_cost -= grid_rewards
    # gerealiseerd = alles wat de batterij/zon instroomde (net-kosten + gemiste teruglevering)
    # min de mutatie van de voorraad: wat nog in de batterij zit, is niet verdiend.
    realized_cost = cash_cost + solar_inflow - (inv_end - inv_start)
    reserve_kwh = sum(k for k, _ in lots)
    coverage = (energy_priced / energy_total) if energy_total else 0.0
    saving = cost_without - realized_cost
    # Schatting: batterij-aandeel = opbrengst van ontladen (huis + net) min de FIFO-kostprijs
    # van die kWh en min het verlies. Zon-aandeel = de rest van de besparing.
    battery_saving = (battery_home_value + arbitrage_income + grid_rewards
                      - discharged_cost - loss_cost)
    solar_saving = saving - battery_saving
    grid_data_ok = not (import_raw == 0 and export_raw == 0 and (charged or discharged or consumption))

    def r(x, n=2):
        return round(x, n)

    return {
        "date": day,
        "supplier": tar["supplier"],
        "saldering": tar["saldering"],
        "feedin_markup": tar["feedin_markup"],
        # vier tegels (gerealiseerd)
        "consumption_kwh": r(consumption),
        "cost_actual_eur": r(realized_cost),
        "cash_cost_eur": r(cash_cost + solar_inflow),
        "cost_without_eur": r(cost_without),
        "saving_eur": r(saving),
        "battery_home_kwh": r(battery_home),
        "battery_home_value_eur": r(battery_home_value),
        "arbitrage_kwh": r(arbitrage_kwh),
        "arbitrage_income_eur": r(arbitrage_income),
        "grid_rewards_eur": r(grid_rewards),
        # reserve in de batterij aan het eind van de dag (niet gerealiseerd, buiten totalen)
        "reserve_kwh": r(reserve_kwh),
        "reserve_value_eur": r(inv_end),
        "unknown_kwh": r(unknown_kwh),
        # verlies: voorraad boven het echte laadniveau, FIFO afgeboekt (gerealiseerd)
        "loss_kwh": r(loss_kwh),
        "loss_eur": r(loss_cost),
        # zon en laden
        "solar_charged_kwh": r(solar_charged),
        "grid_charged_kwh": r(grid_charged),
        "grid_charge_cost_eur": r(grid_charge_cost),
        "battery_saving_eur": r(battery_saving),
        "solar_saving_eur": r(solar_saving),
        # batterij ruw
        "charged_kwh": r(charged),
        "discharged_kwh": r(discharged),
        "import_kwh": r(import_kwh),
        "export_kwh": r(export_kwh),
        "import_solis_kwh": r(import_raw),
        "export_solis_kwh": r(export_raw),
        "battery_to_grid_kwh": r(arbitrage_kwh),
        "soc_start_pct": soc_start,
        "soc_end_pct": soc_end,
        # voorraad aan het eind van de dag, nodig voor de FIFO-keten van de volgende dag
        "lots_end": [[round(k, 4), round(c, 5)] for k, c in lots if k > 1e-6],
        # kwaliteit
        "price_coverage": round(coverage, 3),
        "grid_data_ok": grid_data_ok,
        "n_points": len(pts),
    }


def upsert(record: dict, tar: dict):
    if OUT_FILE.exists():
        doc = json.loads(OUT_FILE.read_text())
    else:
        doc = {"days": []}
    days = {x["date"]: x for x in doc.get("days", [])}
    days[record["date"]] = record
    ordered = [days[k] for k in sorted(days)]

    def tot(key):
        return round(sum(x.get(key, 0) or 0 for x in ordered), 2)

    doc = {
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "currency": "EUR",
        "supplier": ordered[-1].get("supplier", tar["supplier"]),
        "markup_per_kwh": tar["markup"],
        "method": ("Verbruik = homeLoad. Kosten actueel = inkoop x consumentenprijs - "
                   "teruglevering x terugleverprijs. Kosten zonder = verbruik x consumentenprijs. "
                   "Terugleverprijs t/m 2026 (saldering) = (EPEX + energiebelasting) incl. btw + teruglever-opslag aanbieder "
                   "(0 bij methode jaaroverschot); vanaf 2027 EPEX + opslag. "
                   "Grid Rewards (grid-rewards.json, per factuurperiode gelijk verdeeld, incl. btw) tellen als batterij-opbrengst. "
                   "Laden uit zon = gemiste teruglevering; laden uit net (import boven huisverbruik) = consumentenprijs. Ontladen "
                   "naar huis = vermeden inkoop; naar net = inkomsten tegen terugleverprijs. Besparing geschat gesplitst in batterij (arbitrage) en zon. "
                   "Voorraad FIFO: ontladen kWh krijgen de kostprijs van het laadmoment (net = consumentenprijs, zon = gemiste teruglevering). "
                   "Kosten en besparing zijn gerealiseerd; wat nog in de batterij zit staat als reserve buiten de totalen. "
                   "De voorraad is begrensd op laadniveau x capaciteit; het teveel telt als verlies van de batterij. "
                   "Aanbieder per dag staat in days[].supplier."),
        "totals": {
            "days": len(ordered),
            "consumption_kwh": tot("consumption_kwh"),
            "cost_actual_eur": tot("cost_actual_eur"),
            "cost_without_eur": tot("cost_without_eur"),
            "saving_eur": tot("saving_eur"),
            "battery_saving_eur": tot("battery_saving_eur"),
            "solar_saving_eur": tot("solar_saving_eur"),
            "battery_home_kwh": tot("battery_home_kwh"),
            "arbitrage_income_eur": tot("arbitrage_income_eur"),
            "grid_rewards_eur": tot("grid_rewards_eur"),
            "solar_charged_kwh": tot("solar_charged_kwh"),
        },
        "days": ordered,
    }
    OUT_FILE.write_text(json.dumps(doc, indent=1, ensure_ascii=False))
    # Kleine samenvatting voor de homepage (zonder de dagreeks), zie index.html.
    summary = {"generated_at": doc.get("generated_at"), "currency": doc.get("currency"),
               "supplier": doc.get("supplier"), "totals": doc["totals"], "days_count": len(doc["days"])}
    (ROOT / "public" / "data" / "arbitrage-summary.json").write_text(json.dumps(summary, indent=1, ensure_ascii=False))


def previous_lots(day: str):
    """Voorraad aan het eind van de vorige dag (uit arbitrage.json); [] als die dag ontbreekt."""
    prev = (datetime.fromisoformat(day) - timedelta(days=1)).date().isoformat()
    if not OUT_FILE.exists():
        return []
    try:
        doc = json.loads(OUT_FILE.read_text())
    except (ValueError, OSError):
        return []
    for x in doc.get("days", []):
        if x.get("date") == prev:
            return x.get("lots_end") or []
    return []


def process_day(inv_id, sn, day, prices, tz_hours):
    """Verwerk één dag; schrijft weg en geeft het record terug (of None bij overslaan)."""
    tar = load_tariff(day)
    resp = call("/v1/api/inverterDay",
                {"id": inv_id, "sn": sn, "money": "EUR", "time": day, "timeZone": tz_hours})
    points = resp.get("data") or []
    if not points:
        print(f"[{day}] geen meetdata - overgeslagen.", file=sys.stderr)
        return None
    record = compute_day(points, prices, tar, day, lots_in=previous_lots(day))
    if record["price_coverage"] < 0.5:
        print(f"[{day}] te weinig uurprijzen ({record['price_coverage']*100:.0f}%) - overgeslagen.", file=sys.stderr)
        return None
    upsert(record, tar)
    print(f"[{day}] {tar['supplier']}{' + saldering' if tar['saldering'] else ''} | verbruik {record['consumption_kwh']} kWh | "
          f"besparing EUR {record['saving_eur']} (batterij {record['battery_saving_eur']} / zon {record['solar_saving_eur']})")
    if not record["grid_data_ok"]:
        print(f"  LET OP {day}: net-tellers op 0 - kosten mogelijk onbetrouwbaar.", file=sys.stderr)
    return record


def existing_days() -> set:
    """Dagen die al in arbitrage.json staan."""
    if not OUT_FILE.exists():
        return set()
    try:
        doc = json.loads(OUT_FILE.read_text())
    except (ValueError, OSError):
        return set()
    return {x.get("date") for x in doc.get("days", [])}


def days_to_process(yesterday, window: int) -> list:
    """Gisteren + eerdere dagen uit het venster die nog ontbreken.

    Een mislukte run (time-out bij Solis) liet vroeger een permanent gat achter:
    de dag werd nooit meer opgehaald. De dagelijkse run haalt nu zelf achterstand in,
    zolang de dag binnen het bereik van prices.json valt.
    """
    have = existing_days()
    out = []
    for back in range(window, 0, -1):
        day = (yesterday - timedelta(days=back - 1)).isoformat()
        if back == 1 or day not in have:
            out.append(day)
    return out


def main():
    now_utc = datetime.now(timezone.utc)
    tz_hours = int(amsterdam_offset(now_utc).total_seconds() // 3600)
    args = [a.strip() for a in sys.argv[1:] if a.strip()]

    prices = load_prices()
    inv_id, sn = get_inverter()

    if len(args) >= 2:
        # Backfill: bereik van start t/m eind (beide inclusief).
        from datetime import date
        start = date.fromisoformat(args[0])
        end = date.fromisoformat(args[1])
        # prices.json dekt alleen de laatste ~16 dagen; haal de rest als historische
        # EPEX uit energy-charts. prices.json wint bij overlap (autoritatieve day-ahead).
        try:
            hist = fetch_history_prices(args[0], args[1])
            prices = {**hist, **prices}
            print(f"energy-charts: {len(hist)} uurprijzen geladen voor backfill.",
                  file=sys.stderr)
        except Exception as exc:  # noqa: BLE001
            print(f"[warn] historische prijzen ophalen mislukt: {exc}", file=sys.stderr)
        cur = start
        done = 0
        while cur <= end:
            if process_day(inv_id, sn, cur.isoformat(), prices, tz_hours):
                done += 1
            cur += timedelta(days=1)
            time.sleep(2)  # rustig aan met de API
        print(f"Backfill klaar: {done} dagen weggeschreven ({start} t/m {end}).")
    elif args:
        if not process_day(inv_id, sn, args[0], prices, tz_hours):
            sys.exit(0)
    else:
        ams = now_utc + amsterdam_offset(now_utc)
        yesterday = (ams - timedelta(days=1)).date()
        todo = days_to_process(yesterday, CATCHUP_DAYS)
        try:
            hist = fetch_history_prices(todo[0], todo[-1])
            # uursleutels uit prices.json winnen; kwartieren komen alleen uit energy-charts
            prices = {**hist, **prices}
        except Exception as exc:  # noqa: BLE001
            print(f"[warn] kwartierprijzen ophalen mislukt, uurprijzen gebruikt: {exc}", file=sys.stderr)
        if len(todo) > 1:
            print(f"Inhalen: {len(todo)} dagen ({todo[0]} t/m {todo[-1]}).", file=sys.stderr)
        written = 0
        for i, day in enumerate(todo):
            if i:
                time.sleep(2)
            if process_day(inv_id, sn, day, prices, tz_hours):
                written += 1
        if not written:
            sys.exit(0)


if __name__ == "__main__":
    main()
