#!/usr/bin/env bash
#
# /srv/washoi/deploy.sh — publish a pinned engine/game pair and site surfaces.
#
# Runs as the unprivileged `washoi` user and only READS from GitHub (the repo
# deploy keys in /srv/washoi/.ssh are read-only). Publishing is static file
# replacement under /srv/washoi/releases/, which is the only tree Caddy reads.
# No root, no GitHub writes, no service restarts (static content needs no Caddy
# reload; Caddyfile changes are a separate, deliberate step).
#
# Usage:
#   deploy.sh [--force] [SURFACE...]
# Surfaces: site engine-docs fps-docs shagger-docs game studio shagdev client itch  (default: all)
#
#   studio      higherstandardgames/dist -> releases/studio (higherstandardgames.com)
#   site        washoi-net/dist            -> releases/site     (washoi.net)
#   engine-docs shag dist-docs + docs/api  -> releases/docs     (shag.dev/manual/)
#   shagdev     shag.dev/dist              -> releases/shagdev  (shag.dev)
#   fps-docs    fps/dist-docs              -> releases/manual   (manual.washoi.net)
#   Both manuals (engine-docs, shagger-docs) are built with --base /manual/.
#   game        shag/dist (VITE_LOBBY_URL) -> releases/game     (eu.washoi.net)
#   client      newest published wash-fps-rust release -> releases/site/client
#               (washoi.net/client/), read with env/client-release.token
#   itch        shag dist-itch -> higherstandardgames/washoi:html5 (itch.io),
#               once every region runs the pair; butler key in env/itch-butler.key
#
# Idempotent: a surface rebuilds only when its commit changed (or --force).
# Never runs `git clean` (the ignored public/data symlink must survive, §12).
# Never touches assets/, server-data/, certs/ or env/.
#
set -euo pipefail

ROOT=/srv/washoi
REPOS="$ROOT/repos"
RELEASES="$ROOT/releases"
STATE="$ROOT/.deploy-state"
LOGDIR="$ROOT/logs"

# Be the app user even if invoked as root, so git/ssh find the right keys+HOME.
if [[ ${EUID} -eq 0 ]]; then
  exec sudo -u washoi env HOME="$ROOT" "$0" "$@"
fi

# HOME is /srv/washoi (the washoi user's home); git+ssh config live there.
export HOME="$ROOT"
cd "$ROOT"

# The lobby address is baked into the game client at build time.
VITE_LOBBY_URL_EU="wss://eu.washoi.net/lobby"

mkdir -p "$STATE" "$LOGDIR"

# Each run writes its own timestamped log, so there is no single growing file for
# logrotate to rotate; bound the directory by age instead. Runs before the log
# redirect so pruning is not itself written to the log.
find "$LOGDIR" -maxdepth 1 -name 'deploy-*.log' -type f -mtime +14 -delete 2>/dev/null || true

LOG="$LOGDIR/deploy-$(date -u +%Y%m%dT%H%M%SZ).log"
exec > >(tee -a "$LOG") 2>&1

log()  { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
die()  { log "ERROR: $*"; exit 1; }

command -v rsync >/dev/null || die "rsync not installed"

# ---- single-run lock -------------------------------------------------------
exec 9>"$STATE/deploy.lock"
if ! flock -n 9; then
  log "another deploy is already running; nothing to do"
  exit 0
fi

# ---- args ------------------------------------------------------------------
FORCE=0
TARGETS=()
for a in "$@"; do
  case "$a" in
    --force) FORCE=1 ;;
    site|engine-docs|fps-docs|shagger-docs|game|studio|shagdev|client|itch|all) TARGETS+=("$a") ;;
    *) die "unknown argument: $a" ;;
  esac
done
[[ ${#TARGETS[@]} -eq 0 ]] && TARGETS=("all")
want() {
  local t
  for t in "${TARGETS[@]}"; do
    [[ "$t" == "all" || "$t" == "$1" ]] && return 0
  done
  return 1
}

DEPLOYED=0

# ---- helpers ---------------------------------------------------------------
prepare() { # prepare unrelated site repositories from main
  local d="$1"; shift
  log "fetch $d"
  git -C "$d" fetch --prune --quiet origin main
  git -C "$d" merge --ff-only --quiet origin/main

}

changed() { # changed <surface> <current-sha>  -> 0 yes, 1 no
  local f="$STATE/$1.sha"
  [[ $FORCE -eq 1 ]] && return 0
  [[ -f "$f" && "$(cat "$f")" == "$2" ]] && return 1
  return 0
}
mark() { printf '%s\n' "$2" > "$STATE/$1.sha"; log "recorded $1 @ ${2:0:12}"; }

ensure_deps() { # ensure_deps <repo-dir> [no-scripts]  — npm ci only when the lockfile changed
  # no-scripts: dependencies' install scripts never run on this host, which
  # holds the player database and keys; the repository's own postinstall does
  local d="$1" scripts="${2:-}" lock="$d/package-lock.json" key sf
  [[ -f "$lock" ]] || die "no package-lock.json in $d"
  key="$(sha1sum "$lock" | cut -d' ' -f1)"
  sf="$STATE/$(basename "$d").lock"
  if [[ -d "$d/node_modules" && -f "$sf" && "$(cat "$sf")" == "$key" ]]; then
    log "deps unchanged in $d — skipping npm ci"
  else
    log "npm ci in $d"
    if [[ $scripts == no-scripts ]]; then
      ( cd "$d" && npm ci --no-audit --no-fund --ignore-scripts && npm run --if-present postinstall )
    else
      ( cd "$d" && npm ci --no-audit --no-fund )
    fi
    printf '%s\n' "$key" > "$sf"
  fi
}

publish() { # publish <src-dir/> <dest-dir/> [rsync excludes...]
  local src="$1" dest="$2"; shift 2
  [[ -d "$src" ]] || die "build output missing: $src"
  log "publish $src -> $dest"
  mkdir -p "$dest"
  rsync -a --delete "$@" "$src" "$dest"
}

# ---- surfaces --------------------------------------------------------------
deploy_site() {
  local d="$REPOS/washoi-net"
  prepare "$d"
  local cur; cur="$(git -C "$d" rev-parse HEAD)"
  changed site "$cur" || { log "site unchanged"; return; }
  ensure_deps "$d"
  log "build site"
  ( cd "$d" && npm run typecheck && npm run build )
  # The native game's downloads live beside the site (deploy_client), and so
  # does the soundtrack download (publish_soundtrack): keep both.
  publish "$d/dist/" "$RELEASES/site/" --exclude 'client/' --exclude 'soundtrack/'
  publish_soundtrack
  mark site "$cur"; DEPLOYED=1
}

# washoi.net/soundtrack/ost.zip, linked from the site's /download page: the
# game's own soundtrack package, served as is (a .pk3 is a zip). Copied from
# the published game data, so it follows game releases. Written atomically and
# only when it changed.
# The soundtrack downloads on /download: each game pk3 served as a zip.
publish_soundtrack() {
  local dir="$RELEASES/site/soundtrack" pair src out
  mkdir -p "$dir"
  for pair in washoi_soundtrack.pk3:ost.zip washoi_campaign_soundtrack.pk3:campaign.zip; do
    src="$RELEASES/game/data/${pair%%:*}" out="$dir/${pair##*:}"
    [[ -f "$src" ]] || { log "soundtrack: $src missing; skipped"; continue; }
    cmp -s "$src" "$out" && continue
    log "publish soundtrack -> $out"
    cp "$src" "$out.tmp" && chmod 0644 "$out.tmp" && mv -f "$out.tmp" "$out"
  done
}

# Engine main selects a matching engine/game pair, fetched independently.
source "$ROOT/workspace.sh"
prepare_shag() {
  local d="$REPOS/shag"
  local result=0
  washoi_prepare || result=$?
  [[ $result != 75 ]] || exit 0
  [[ $result == 0 ]] || die "workspace preparation failed"
  ensure_deps "$d" no-scripts
}

# The engine manual, served at shag.dev/manual/ (built with --base /manual/).
deploy_engine_docs() {
  prepare_shag
  local d="$REPOS/shag" cur; cur="$(washoi_pair_id)"
  changed engine-docs "$cur" || { log "engine-docs unchanged"; return; }
  log "build engine docs (api + manual)"
  ( cd "$d" && npm run docs:api && npm run docs:build -- --base /manual/ )
  publish "$d/dist-docs/" "$RELEASES/docs/"
  # The manual is its own root; typedoc output is a subpath of it.
  publish "$d/docs/api/" "$RELEASES/docs/api/"
  mark engine-docs "$cur"; DEPLOYED=1
}

# The SHAGGER manual (Higher-Standard-Games/shagger, docs/manual, VitePress),
# served at shagger.shag.dev/manual/ (built with --base /manual/). Built from
# shagger main.
deploy_shagger_docs() {
  local d="$REPOS/shagger"
  prepare "$d"
  local cur; cur="$(git -C "$d" rev-parse HEAD)"
  changed shagger-docs "$cur" || { log "shagger-docs unchanged"; return; }
  ensure_deps "$d" no-scripts
  log "build SHAGGER manual"
  ( cd "$d" && npm run docs:build -- --base /manual/ )
  publish "$d/dist-docs/" "$RELEASES/shagger/"
  mark shagger-docs "$cur"; DEPLOYED=1
}

deploy_fps_docs() {
  prepare_shag
  local d="$REPOS/shag"
  local cur; cur="$(washoi_pair_id)"
  changed fps-docs "$cur" || { log "fps-docs unchanged"; return; }
  log "build FPS game manual"
  washoi_game run docs:build
  publish "$d/src/games/fps/dist-docs/" "$RELEASES/manual/"
  mark fps-docs "$cur"; DEPLOYED=1
}

deploy_game() {
  prepare_shag
  local d="$REPOS/shag" cur; cur="$(washoi_pair_id)"
  changed game "$cur" || { log "game unchanged"; return; }
  log "build game client (VITE_LOBBY_URL=$VITE_LOBBY_URL_EU)"
  washoi_game run build:server
  NODE_OPTIONS=--max-old-space-size=3072 VITE_LOBBY_URL="$VITE_LOBBY_URL_EU" washoi_game run build
  publish "$d/dist/" "$RELEASES/game/" \
    --exclude 'sourcemaps/' --exclude 'stats.html' --exclude 'data/'
  rsync -a --exclude demos/ --exclude washoi_textures.pk3 "$d/dist/data/" "$RELEASES/game/data/"
  publish_soundtrack
  mark game "$cur"; DEPLOYED=1
}

deploy_studio() {
  local d="$REPOS/higherstandardgames"
  prepare "$d"
  local cur; cur="$(git -C "$d" rev-parse HEAD)"
  changed studio "$cur" || { log "studio unchanged"; return; }
  ensure_deps "$d"
  log "build studio"
  ( cd "$d" && npm run build )
  [[ -s "$d/dist/index.html" ]] || die "studio build is missing index.html"
  publish "$d/dist/" "$RELEASES/studio/"
  mark studio "$cur"; DEPLOYED=1
}

# The shag.dev site (Higher-Standard-Games/shag.dev, private; deploy key alias
# github-shagdev): prerendered static pages, served at shag.dev/.
deploy_shagdev() {
  local d="$REPOS/shagdev"
  prepare "$d"
  local cur; cur="$(git -C "$d" rev-parse HEAD)"
  changed shagdev "$cur" || { log "shagdev unchanged"; return; }
  ensure_deps "$d" no-scripts
  log "build shag.dev"
  ( cd "$d" && npm run build && npm test )
  [[ -s "$d/dist/index.html" ]] || die "shag.dev build is missing index.html"
  publish "$d/dist/" "$RELEASES/shagdev/"
  mark shagdev "$cur"; DEPLOYED=1
}

# The native game: GitHub's newest published (not draft) release.
# The script is read from the pinned game checkout as the previous deploy
# left it (the client goes before deploy_game updates it), so a change to it
# ships on the timer run after it is merged; an installed
# /srv/washoi/client-release.sh is the fallback for a checkout from before
# the script existed. Neither: the other surfaces deploy as
# before. A failed fetch keeps the last release served and does not fail
# the deploy (activation runs after a successful deploy only).
deploy_client() {
  local script="$REPOS/shag/src/games/fps/scripts/deployment/client-release.sh"
  if [[ ! -f "$script" ]]; then
    script="$ROOT/client-release.sh"
  fi
  if [[ ! -f "$script" ]]; then
    log "client: no client-release.sh in the game checkout or $ROOT; skipped"
    return
  fi
  log "client: publishing with $script"
  # shellcheck source=client-release.sh
  source "$script"
  washoi_client_publish https://api.github.com Higher-Standard-Games/wash-fps-rust \
    "$ROOT/env/client-release.token" "$RELEASES/site/client" https://washoi.net/client \
    "$STATE/client.tag" || log "client: release not published; the previous one stays"
}

# The public itch.io build, from the pinned pair, once every region's lobby
# runs it (each activation writes its region's release.json). Read from the
# game checkout like the client script, so a change to it ships with the game.
# A run that finds a region still on the old pair pushes nothing and the next
# timer run tries again. A failed build or push never fails the deploy:
# activation runs after a successful deploy only.
deploy_itch() {
  prepare_shag
  local script="$REPOS/shag/src/games/fps/scripts/deployment/itch-release.sh"
  if [[ ! -f "$script" ]]; then
    log "itch: no itch-release.sh in the game checkout; skipped"
    return
  fi
  # shellcheck source=itch-release.sh
  source "$script"
  washoi_itch_publish "$REPOS/shag" "$ROOT/env/itch-butler.key" "$ROOT/bin/butler" "$STATE" \
    "$(washoi_pair_id)" https://eu.washoi.net https://us.washoi.net \
    || log "itch: not pushed; itch.io keeps the build it has"
}

# ---- run -------------------------------------------------------------------
log "deploy start: targets=${TARGETS[*]} force=$FORCE"

# The client goes first: it needs no build, and a slow or failing build of
# another surface must not hold back a new native release.
want client      && deploy_client
want site        && deploy_site
want engine-docs && deploy_engine_docs
want fps-docs    && deploy_fps_docs
want shagger-docs && deploy_shagger_docs
want game        && deploy_game
want studio      && deploy_studio
want shagdev     && deploy_shagdev
want itch        && deploy_itch

if [[ $DEPLOYED -eq 1 ]]; then
  log "deploy done — published content updated (Caddy serves from disk; no reload needed)"
else
  log "deploy done — nothing changed"
fi
log "log: $LOG"
