"""
tweet_fout.py — Maakt een mislukte X-post zichtbaar in GitHub Actions.

Gebruikt door daily_post.py, weekly_post.py, alert_post.py en article_tweet.py. Zet de
oorzaak bovenaan de run (::error) en in de samenvatting. De aanroeper gooit de fout daarna
door, zodat de run rood wordt.
"""

from __future__ import annotations

import os


def meld_postfout(exc: Exception, wat: str, herstel: str) -> None:
    """wat: welke tweet, bv. "dagelijkse tweet". herstel: hoe hij alsnog geplaatst wordt."""
    status = getattr(getattr(exc, "response", None), "status_code", None)
    detail = " ".join(str(exc).split()) or type(exc).__name__
    if status == 402:
        titel = f"X-credits op - {wat} NIET gepost"
        actie = "Koop credits bij in de X Developer Console."
    else:
        titel = f"{wat[0].upper()}{wat[1:]} NIET gepost"
        actie = "Bekijk de log van deze stap voor de oorzaak."
    tekst = f"{actie} {herstel} Melding van X: {detail}"
    # Workflow-commando's lezen % als escape-teken.
    print(f"::error title={titel}::{tekst.replace('%', '%25')}", flush=True)

    summary_pad = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_pad:
        with open(summary_pad, "a", encoding="utf-8") as f:
            f.write(f"## ❌ {titel}\n\n{tekst}\n\n")
