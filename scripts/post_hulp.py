"""post_hulp.py — wat daily_post.py, weekly_post.py en alert_post.py delen."""

from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone


def get_now_local() -> datetime:
    """Huidige tijd in Europe/Amsterdam, naive datetime."""
    try:
        from zoneinfo import ZoneInfo
        return datetime.now(ZoneInfo("Europe/Amsterdam")).replace(tzinfo=None)
    except Exception:
        # Fallback voor systemen zonder tzdata: ruwe DST-benadering
        utc = datetime.now(timezone.utc).replace(tzinfo=None)
        # NL is UTC+1 (winter) of UTC+2 (zomer). DST = laatste zo maart t/m laatste zo oktober.
        y = utc.year
        m_last = datetime(y, 3, 31)
        while m_last.weekday() != 6:
            m_last -= timedelta(days=1)
        o_last = datetime(y, 10, 31)
        while o_last.weekday() != 6:
            o_last -= timedelta(days=1)
        is_summer = m_last <= utc < o_last
        return utc + timedelta(hours=2 if is_summer else 1)


def fmt_ct(ct: float) -> str:
    """Formateer ct-waarde in NL-notatie, bijv. '3,2' of '-12,5'."""
    return f"{ct:.1f}".replace(".", ",")


def post_tweet(text: str) -> None:
    import tweepy

    creds = {
        "consumer_key":        os.environ["X_API_KEY"],
        "consumer_secret":     os.environ["X_API_SECRET"],
        "access_token":        os.environ["X_ACCESS_TOKEN"],
        "access_token_secret": os.environ["X_ACCESS_SECRET"],
    }
    client = tweepy.Client(**creds)
    response = client.create_tweet(text=text)
    tweet_id = response.data.get("id") if response and response.data else "?"
    print(f"OK tweet gepost: id={tweet_id}")
