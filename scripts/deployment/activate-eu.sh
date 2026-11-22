#!/usr/bin/env bash
set -euo pipefail
ROOT=${WASHOI_ROOT:-/srv/washoi}
STATE="$ROOT/.deploy-state"
exec 9<>"$STATE/deploy.lock"
flock -n 9 || exit 0
[[ -s "$STATE/game.sha" ]] || exit 0
sha=$(cat "$STATE/game.sha")
[[ $sha =~ ^[0-9a-f]{40}$ ]]
[[ $(cat "$STATE/backend.sha" 2>/dev/null || true) != "$sha" ]] || exit 0
test -s "$ROOT/repos/shag/dist-server/lobby-server.mjs"
test -s "$ROOT/repos/shag/dist-server/bot-server.mjs"
# With washoi-bots disabled the lobby seats bots itself and needs the match runner.
services=(washoi-lobby)
if systemctl is-enabled --quiet washoi-bots 2>/dev/null; then
  services+=(washoi-bots)
else
  test -s "$ROOT/repos/shag/dist-server/bot-runner.mjs"
fi
systemctl restart "${services[@]}"
sleep 3
systemctl is-active --quiet "${services[@]}"
sudo -u washoi /bin/bash -c 'printf "%s\n" "$1" > "$2/backend.sha.tmp"; mv "$2/backend.sha.tmp" "$2/backend.sha"' -- "$sha" "$STATE"
# eu.washoi.net/release.json names the pair this region's lobby runs; the itch
# surface pushes once every region serves the same pair.
sudo -u washoi /bin/bash -c 'printf "{\"pair\":\"%s\"}\n" "$1" > "$2/.release.json.tmp"; mv "$2/.release.json.tmp" "$2/release.json"' -- "$sha" "$ROOT/releases/game"
echo "activated EU backend $sha"
