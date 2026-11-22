#!/usr/bin/env bash
# itch-release.sh with a fake npm and butler, and regions on disk (curl reads file://).
set -euo pipefail
source "${1:-$(dirname "$0")/../itch-release.sh}"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
repo="$scratch/repo" state="$scratch/state" log="$scratch/calls.log"
mkdir -p "$repo" "$state" "$scratch/bin" "$scratch/eu" "$scratch/us"
export ITCH_TEST_LOG="$log"
# npm: build:itch writes dist-itch (unless told to fail); itch:push records
# the butler and key it was given.
cat >"$scratch/bin/npm" <<'MOCK'
#!/usr/bin/env bash
echo "npm $*" >>"$ITCH_TEST_LOG"
case "$2" in
  build:itch)
    [[ -z ${ITCH_TEST_BUILD_FAILS:-} ]] || exit 1
    mkdir -p dist-itch && echo game >dist-itch/index.html ;;
  itch:push)
    echo "push BUTLER=$BUTLER KEY=$BUTLER_API_KEY $*" >>"$ITCH_TEST_LOG"
    [[ -z ${ITCH_TEST_PUSH_FAILS:-} ]] || exit 1 ;;
esac
MOCK
printf '#!/usr/bin/env bash\n' >"$scratch/butler"
chmod +x "$scratch/bin/npm" "$scratch/butler"
export PATH="$scratch/bin:$PATH"
printf 'secret-key' >"$scratch/key"
pair=1111111111111111111111111111111111111111
live() { printf '{"pair":"%s"}\n' "$2" >"$scratch/$1/release.json"; }
publish() { washoi_itch_publish "$repo" "$scratch/key" "$scratch/butler" "$state" "$1" "file://$scratch/eu" "file://$scratch/us"; }
pushes() { grep -c '^push ' "$log" || true; }
builds() { grep -c 'build:itch' "$log" || true; }

# No key, or no butler: skipped, nothing built.
washoi_itch_publish "$repo" "$scratch/none" "$scratch/butler" "$state" "$pair" "file://$scratch/eu" | grep -q 'no butler key'
washoi_itch_publish "$repo" "$scratch/key" "$scratch/nobutler" "$state" "$pair" "file://$scratch/eu" | grep -q 'no butler at'
[[ ! -e "$log" ]]

# US still runs the previous pair: built once, nothing pushed, and a waiting run succeeds.
live eu "$pair"
live us 2222222222222222222222222222222222222222
publish "$pair" | grep -q "waiting for file://$scratch/us (live: 222222222222, wanted: 111111111111)"
[[ $(builds) == 1 && $(pushes) == 0 && ! -e "$state/itch.sha" ]]
# A region with no release.json is waited for too, and so is one whose site
# answers a missing file with its index.html.
rm "$scratch/us/release.json"
publish "$pair" | grep -q 'live: unknown'
echo '<!doctype html><html></html>' >"$scratch/us/release.json"
publish "$pair" | grep -q 'live: unknown'
[[ $(builds) == 1 && $(pushes) == 0 ]]

# Every region on the pair: pushed with the key, from the build already made.
live us "$pair"
publish "$pair" | grep -q "pushed 111111111111"
[[ $(builds) == 1 && $(pushes) == 1 ]]
grep -q "^push BUTLER=$scratch/butler KEY=secret-key run itch:push -- --production --skip-build$" "$log"
[[ $(cat "$state/itch.sha") == "$pair" ]]

# The same pair again: nothing built or pushed.
publish "$pair" | grep -q 'already pushed'
[[ $(builds) == 1 && $(pushes) == 1 ]]

# A failed push fails the surface and is tried again on the next run.
pair2=3333333333333333333333333333333333333333
live eu "$pair2"
live us "$pair2"
if ITCH_TEST_PUSH_FAILS=1 publish "$pair2" >/dev/null; then echo 'FAIL: a failed push must fail'; exit 1; fi
[[ $(cat "$state/itch.sha") == "$pair" ]]
publish "$pair2" | grep -q "pushed 333333333333"
[[ $(builds) == 2 ]]

# A failed build pushes nothing, and the next run builds again.
pair3=4444444444444444444444444444444444444444
live eu "$pair3"
live us "$pair3"
if ITCH_TEST_BUILD_FAILS=1 publish "$pair3" >/dev/null; then echo 'FAIL: a failed build must fail'; exit 1; fi
[[ ! -e "$state/itch-built.sha" && $(cat "$state/itch.sha") == "$pair2" ]]
publish "$pair3" | grep -q "pushed 444444444444"
[[ $(builds) == 4 ]]

# Not a pair id: refused.
if publish "not-a-pair" >/dev/null; then echo 'FAIL: accepted a malformed pair id'; exit 1; fi

echo 'PASS: skipped without key or butler, waits for every region (old pair or none), builds once per pair, pushes with the key, idempotent, retries after a failed push or build, refuses a malformed pair'
