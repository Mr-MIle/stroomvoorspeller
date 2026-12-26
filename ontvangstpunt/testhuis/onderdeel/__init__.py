"""Alleen om te testen: een nagebootste slimme meter en thuisbatterij, met 9 dagen geschiedenis."""
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from homeassistant.helpers.discovery import async_load_platform
from homeassistant.helpers.start import async_at_started
from homeassistant.util import dt as dt_util

DOMAIN = "testhuis"
TZ = ZoneInfo("Europe/Amsterdam")
BEGIN = datetime(2026, 12, 14, tzinfo=TZ).timestamp()
# naam, soort, beginstand
SENSOREN = {
    "p1_meter_energie_import_tarief_1": ("P1 meter Energie-import tarief 1", 4821.0),
    "p1_meter_energie_import_tarief_2": ("P1 meter Energie-import tarief 2", 5413.0),
    "p1_meter_energie_export_tarief_1": ("P1 meter Energie-export tarief 1", 1200.0),
    "p1_meter_energie_export_tarief_2": ("P1 meter Energie-export tarief 2", 3110.0),
    "thuisbatterij_totaal_geladen": ("Thuisbatterij Totaal geladen", 1820.0),
    "thuisbatterij_totaal_ontladen": ("Thuisbatterij Totaal ontladen", 1650.0),
}
_verloop: list[tuple] = [(4821.0, 5413.0, 1200.0, 3110.0, 1820.0, 1650.0, 20.0)]


def stand(ts: float) -> tuple:
    """Standen op tijd ts, per 5 minuten opgebouwd. Dezelfde tijd geeft altijd dezelfde stand."""
    n = max(0, int((ts - BEGIN) // 300))
    while len(_verloop) <= n:
        i = len(_verloop) - 1
        t = datetime.fromtimestamp(BEGIN + i * 300, TZ)
        u, s = t.hour + t.minute / 60, list(_verloop[-1])
        last = 0.25 + (0.9 if 17 <= u < 22 else 0.3 if 7 <= u < 9 else 0) + (1.6 if i % 7 == 0 else 0)
        zon = max(0.0, 1.4 * (1 - abs(u - 12.5) / 3.5)) if t.day % 3 else 0.2 * (9 < u < 16)
        netto, bat, vol = last - zon, 0.0, s[6] / 100 * 9
        if 2 <= u < 5 and vol < 9:
            bat = min(2.5, (9 - vol) * 12 / 0.95)
        elif netto < 0 and vol < 9:
            bat = min(2.5, -netto)
        elif (7 <= u < 9 or 16.5 <= u < 21) and netto > 0 and vol > 0.5:
            bat = -min(2.5, netto, (vol - 0.5) * 12 * 0.95)
        net = (netto + bat) / 12
        dal = u < 7 or u >= 23 or t.weekday() >= 5
        s[(0 if dal else 1) if net > 0 else (2 if dal else 3)] += abs(net)
        s[4 if bat > 0 else 5] += abs(bat) / 12
        s[6] = min(100, max(0, (vol + (bat * 0.95 if bat > 0 else bat / 0.95) / 12) / 9 * 100))
        _verloop.append(tuple(s))
    return _verloop[n]


async def async_setup(hass, config):
    hass.async_create_task(async_load_platform(hass, "sensor", DOMAIN, {}, config))

    async def vul(_hass):
        from homeassistant.components.recorder import get_instance

        await get_instance(hass).async_add_executor_job(_geschiedenis, hass)
        await hass.async_add_executor_job(open(hass.config.path("geschiedenis-klaar"), "w").close)

    async_at_started(hass, vul)
    return True


def _geschiedenis(hass):
    """9 dagen aan cijfers per 5 minuten, zoals de recorder ze zelf zou hebben bewaard."""
    import time

    from sqlalchemy import func, select

    from homeassistant.components.recorder.db_schema import StatisticsMeta, StatisticsShortTerm
    from homeassistant.components.recorder.util import session_scope

    ids = [f"sensor.{k}" for k in SENSOREN] + ["sensor.thuisbatterij_lading"]
    for _ in range(90):   # wacht tot de recorder de sensoren kent (eerste ronde van 5 minuten)
        with session_scope(hass=hass, read_only=True) as s:
            meta = {m.statistic_id: m.id for m in s.execute(select(StatisticsMeta).where(StatisticsMeta.statistic_id.in_(ids))).scalars()}
        if len(meta) == len(ids):
            break
        time.sleep(5)
    else:
        return
    with session_scope(hass=hass) as s:
        eerste = {i: s.execute(select(func.min(StatisticsShortTerm.start_ts)).where(StatisticsShortTerm.metadata_id == meta[i])).scalar() for i in ids}
        if min(eerste.values()) < time.time() - 86400:
            return
        for k, i in enumerate(ids):
            eind = eerste[i]
            rijen = list(s.execute(select(StatisticsShortTerm).where(StatisticsShortTerm.metadata_id == meta[i])).scalars())
            basis = stand(eind + 300 - 9 * 86400)
            if k < 6:
                for r in rijen:
                    r.sum = stand(r.start_ts + 300)[k] - basis[k]
            t = eind - 9 * 86400
            while t < eind:
                w = stand(t + 300)[k]
                s.add(StatisticsShortTerm(metadata_id=meta[i], start_ts=t, created_ts=time.time(), **({"state": w, "sum": w - basis[k]} if k < 6 else {"mean": w, "min": w, "max": w})))
                t += 300
