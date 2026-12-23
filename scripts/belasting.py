"""Energiebelasting van het jaar waarin een uur valt.

Rond 1 januari staan er uren van twee belastingjaren in dezelfde data: op 31 december
zijn de prijzen van 1 januari al bekend. config.json heeft het actuele tarief in
taxes, komende jaren in taxes.per_jaar en alle jaren in belasting_per_jaar.
Zelfde regel als ebVoor in public/app.js.
"""


def eb_voor(config: dict, tijd=None, standaard: float = 0.0916) -> float:
    """EUR/kWh excl. btw voor een datum/tijd (ISO-tekst of datetime). Zonder tijd: actueel."""
    config = config or {}
    taxes = config.get("taxes") or {}
    nu = float(taxes.get("energiebelasting_per_kwh", standaard))
    if not tijd:
        return nu
    jaar = str(tijd)[:4]
    if jaar == str(taxes.get("year")):
        return nu
    straks = (taxes.get("per_jaar") or {}).get(jaar)
    if isinstance(straks, dict) and "energiebelasting_per_kwh" in straks:
        return float(straks["energiebelasting_per_kwh"])
    rij = ((config.get("belasting_per_jaar") or {}).get("jaren") or {}).get(jaar)
    if isinstance(rij, dict) and "eb" in rij:
        return float(rij["eb"]) + float(rij.get("ode") or 0)
    return nu
