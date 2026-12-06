#!/usr/bin/env bash
# wacht_op_prijzen.sh - draait check_new_prices.py net zo lang tot er iets te doen is.
#
# Waarom (6 dec 2026): Pipedream start check-prices.yml maar een keer per dag (~13:20)
# en de GitHub-cron valt op drukke dagen bijna helemaal weg. Vond die ene check toen
# alleen de uurprijzen van EnergyZero, dan stonden de echte ENTSO-E-kwartieren pas
# uren later op de site (6 dec: 18:55 i.p.v. rond 14:00). Dit script blijft daarom
# binnen dezelfde run pollen, tot uiterlijk WACHT_TOT (Amsterdamse tijd).
#
# Exitcodes (voor `steps.<id>.outcome` in de workflow):
#   0 -> check_new_prices.py zegt "go": pipeline draaien
#   1 -> niets te doen: al klaar (ENTSO-E staat er), of deadline bereikt
#
# Instelbaar via env: WACHT_TOT (HH:MM, standaard 18:30), WACHT_INTERVAL (seconden,
# standaard 600). Draait altijd minstens een keer, ook als de deadline al voorbij is.
set -u

wacht_tot="${WACHT_TOT:-18:30}"
interval="${WACHT_INTERVAL:-600}"
deadline=$(TZ=Europe/Amsterdam date -d "today ${wacht_tot}" +%s)

while true; do
  python scripts/check_new_prices.py
  rc=$?
  if [ "$rc" -eq 0 ]; then
    echo "[wacht] Nieuwe prijzen gevonden - pipeline starten."
    exit 0
  fi
  if [ "$rc" -eq 2 ]; then
    echo "[wacht] Niets meer te doen voor vandaag."
    exit 1
  fi
  now=$(date +%s)
  if [ $((now + interval)) -gt "$deadline" ]; then
    echo "[wacht] Deadline ${wacht_tot} (Amsterdam) bereikt - stoppen. De volgende update-prices-run pakt de rest op."
    exit 1
  fi
  echo "[wacht] Nog niets; volgende poging over $((interval / 60)) min ($(TZ=Europe/Amsterdam date -d "@$((now + interval))" +%H:%M))."
  sleep "$interval"
done
