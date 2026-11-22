#!/usr/bin/env bash
#
# itch-release.sh — sourced by deploy.sh (EU) for the `itch` surface: the
# public itch.io build (higherstandardgames/washoi:html5), pushed when a new
# engine/game pair is live in every region.
#
# The itch build plays on every region, so it goes out only once each region's
# activation has restarted its lobby on the pair (<region>/release.json, which
# activation writes). Until then each deploy run reports what it waits for
# and pushes nothing; the build is made once per pair and kept for the push.
#
# The butler API key is read from a file under env/ that this script never
# writes. Without the key or the butler binary the surface is skipped. The
# staging page (washoi-staging) is not pushed from here.
#
# State under <state-dir>: itch-built.sha (the pair dist-itch was built from)
# and itch.sha (the pair last pushed).

# washoi_itch_publish <repo-dir> <key-file> <butler> <state-dir> <pair-id> <region-url...>
#   0 pushed, already pushed, waiting for a region or skipped;
#   1 failed (itch.io keeps the build it has).
washoi_itch_publish() {
  local repo="$1" key_file="$2" butler="$3" state="$4" pair="$5"
  shift 5
  local url live
  if [[ ! -s "$key_file" ]]; then
    echo "itch: no butler key at $key_file; skipped"
    return 0
  fi
  if [[ ! -x "$butler" ]]; then
    echo "itch: no butler at $butler; skipped"
    return 0
  fi
  if [[ ! "$pair" =~ ^[0-9a-f]{40}$ ]]; then
    echo "itch: '$pair' is not a pair id"
    return 1
  fi
  if [[ -f "$state/itch.sha" && "$(<"$state/itch.sha")" == "$pair" ]]; then
    echo "itch: ${pair:0:12} already pushed"
    return 0
  fi
  if [[ ! -f "$state/itch-built.sha" || "$(<"$state/itch-built.sha")" != "$pair" || ! -s "$repo/dist-itch/index.html" ]]; then
    echo "itch: build ${pair:0:12}"
    rm -f "$state/itch-built.sha"
    if ! (cd "$repo" && NODE_OPTIONS=--max-old-space-size=3072 npm run build:itch); then
      echo "itch: build failed"
      return 1
    fi
    if [[ ! -s "$repo/dist-itch/index.html" ]]; then
      echo "itch: the build made no dist-itch/index.html"
      return 1
    fi
    printf '%s\n' "$pair" >"$state/itch-built.sha"
  fi
  for url in "$@"; do
    live="$(curl -fsS --max-time 15 "$url/release.json" 2>/dev/null | jq -r '.pair // empty' 2>/dev/null)" || live=""
    if [[ "$live" != "$pair" ]]; then
      live="${live:0:12}"
      echo "itch: waiting for $url (live: ${live:-unknown}, wanted: ${pair:0:12})"
      return 0
    fi
  done
  echo "itch: every region runs ${pair:0:12}; pushing"
  if ! (cd "$repo" && BUTLER="$butler" BUTLER_API_KEY="$(<"$key_file")" npm run itch:push -- --production --skip-build); then
    echo "itch: push failed"
    return 1
  fi
  printf '%s\n' "$pair" >"$state/itch.sha"
  echo "itch: pushed ${pair:0:12}"
}
