#!/usr/bin/env bash
# Commit wat klaarstaat (git add) en push, met herhaling als main intussen veranderd is.
#
#   git add <bestanden>
#   bash scripts/commit-push.sh "auto: bericht"
#
# Alle workflows die naar main committen gebruiken dit script. Lukt de push niet, dan
# wordt de nieuwste main opgehaald en de commit van deze run daar opnieuw op gezet.
# Hoogstens 5 pogingen, nooit --force. Lukt het dan nog niet, dan mislukt de run.
#
# Hebben main en deze run dezelfde regels veranderd, dan geldt per bestand:
#  - handmatige wijziging op main: main wint; de volgende run ververst het bestand weer
#  - alleen automatische commits op main: deze run wint. Logbestanden (LOGS) worden
#    per blok samengevoegd, zodat regels van de andere run niet verdwijnen.
#
# "Automatisch" is: botnaam als auteur én een vast commitbericht (AUTO). De botnaam
# alleen is niet genoeg, want handwerk is ook weleens onder die naam gepusht. Krijgt een
# workflow een ander commitbericht, pas AUTO dan aan; anders telt hij als handwerk.

set -uo pipefail

BOTS='^(stroomvoorspeller-bot|github-actions\[bot\])$'
AUTO='^(auto: |backfill: archief |chore: update tweet_state|chore: sitemap en llms)'
LOGS=' 03-data/prediction_log.json public/data/publicatie.json public/data/tweet_state.json '
POGINGEN=5
WACHT="${COMMIT_PUSH_WACHT:-5}"   # seconden, maal het nummer van de poging

fout() { echo "::error::$1"; exit 1; }

# Zet bestand $2 op de versie uit commit $1 (of verwijder het als het daar niet bestaat).
neem_versie() {
  if git cat-file -e "$1:$2" 2>/dev/null; then
    git checkout -q "$1" -- "$2"
  else
    git rm -q -f --ignore-unmatch -- "$2"
  fi
}

# Is $1 (pad) op main sinds de start van deze run met de hand veranderd?
handmatig() {
  local naam bericht
  while IFS=$'\t' read -r naam bericht; do
    [[ "$naam" =~ $BOTS && "$bericht" =~ $AUTO ]] || return 0
  done < <(git log --full-history --no-merges --format='%an%x09%s' "$basis..$nieuw" -- "$1")
  return 1
}

geldige_json() { node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$1" 2>/dev/null; }

los_op() {
  local f="$1" tmp
  if handmatig "$f"; then
    echo "::warning::$f is intussen met de hand gewijzigd; die versie blijft staan."
    neem_versie "$nieuw" "$f"
    return
  fi
  if [[ "$LOGS" == *" $f "* ]]; then
    tmp="$(mktemp -d)"
    if git show "$basis:$f" > "$tmp/basis" 2>/dev/null \
      && git show "$nieuw:$f" > "$tmp/main" 2>/dev/null \
      && git show "$werk:$f" > "$tmp/run" 2>/dev/null \
      && git merge-file -p --theirs "$tmp/main" "$tmp/basis" "$tmp/run" > "$tmp/uit" \
      && geldige_json "$tmp/uit"; then
      echo "$f: samengevoegd met de andere automatische run."
      cp "$tmp/uit" "$f" && git add -- "$f"
      return
    fi
  fi
  echo "$f: ook door een andere automatische run gewijzigd; deze run wint."
  neem_versie "$werk" "$f"
}

# Zet de commit van deze run ($werk) opnieuw op de nieuwste main.
zet_op_nieuwste_main() {
  local f conflicten
  git fetch -q origin "refs/heads/$tak" || return 1
  nieuw="$(git rev-parse FETCH_HEAD)"
  git merge-base --is-ancestor "$basis" "$nieuw" || fout "De geschiedenis van $tak is herschreven; niets gepusht."
  git reset -q --hard "$nieuw" || return 1

  if ! git -c merge.renames=false cherry-pick --no-commit "$werk" >/dev/null 2>&1; then
    conflicten="$(git diff --name-only --diff-filter=U)"
    [ -n "$conflicten" ] || return 1
    while IFS= read -r f; do los_op "$f" || return 1; done <<< "$conflicten"
  fi

  # Een samenvoeging zonder conflict kan toch kapotte JSON geven.
  while IFS= read -r f; do
    [ ! -f "$f" ] || geldige_json "$f" || los_op "$f" || return 1
  done < <(git diff --cached --name-only -- '*.json')

  [ -z "$(git diff --name-only --diff-filter=U)" ] || fout "Onopgelost conflict; niets gepusht."
  [ -z "$(git diff --cached --name-only -G'^(<<<<<<<|>>>>>>>) ')" ] || fout "Conflictmarkering gevonden; niets gepusht."

  git diff --cached --quiet || git commit -q -C "$werk"
}

main() {
  local bericht="${1:-}" poging
  [ -n "$bericht" ] || fout "Gebruik: commit-push.sh \"commitbericht\""
  if git diff --cached --quiet; then
    echo "Geen wijzigingen, niets te committen."
    return 0
  fi
  # Een herhaling gooit niet-gecommitte wijzigingen weg. In een run is dat goed,
  # op een gewone computer niet.
  [ "${GITHUB_ACTIONS:-}" = "true" ] || fout "Dit script is alleen voor GitHub Actions."
  tak="$(git branch --show-current)"
  [ -n "$tak" ] || fout "Geen tak uitgecheckt."

  git commit -q -m "$bericht" || fout "Commit mislukt."
  werk="$(git rev-parse HEAD)"
  basis="$(git rev-parse HEAD^)"

  for ((poging = 1; poging <= POGINGEN; poging++)); do
    if [ "$poging" -eq 1 ] || zet_op_nieuwste_main; then
      if git push -q origin "HEAD:refs/heads/$tak"; then
        echo "Gepusht (poging $poging)."
        return 0
      fi
    fi
    echo "Push mislukt (poging $poging van $POGINGEN)."
    [ "$poging" -eq "$POGINGEN" ] || sleep $((poging * WACHT))
  done
  fout "Push na $POGINGEN pogingen mislukt; de wijzigingen van deze run staan niet op $tak."
}

# In een functie, zodat bash alles gelezen heeft voordat git dit bestand kan vervangen.
main "$@"; exit $?
