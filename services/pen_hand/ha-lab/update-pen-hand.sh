#!/usr/bin/env bash
# Updates pen-hand on rock-5c to the newest pen-hand-v* tag of the plugin repo: check out the tag, reinstall the service
# package into its venv (never its dependencies), restart, and wait for /health to report the new version. Anything that
# goes wrong puts the previous tag back, so the service is never left down. Modelled on update-rkllama.sh.
# Prints from=, then to= (exit 0) or reason= (exit 1), for ha-lab.
set -uo pipefail
HOME_DIR="${PEN_HAND_HOME:-$HOME/pen-hand}"
URL="${PEN_HAND_URL:-http://127.0.0.1:8765}"
WAIT="${PEN_HAND_WAIT:-180}"

version() { curl -fsS -m 5 "$URL/health" 2>/dev/null | sed -n 's/.*"version" *: *"\([^"]*\)".*/\1/p' | grep .; }
wait_for() { local t=0; until [ "$(version)" = "$1" ]; do t=$((t + 1)); [ "$t" -gt "$WAIT" ] && return 1; sleep 1; done; }
restart() { sudo systemctl restart pen-hand.service; }
fail() { echo "reason=$1"; exit 1; }

cd "$HOME_DIR/src" || fail "$HOME_DIR/src is missing"
old="$(version)" || fail "the service is not answering, so its version is unknown"
echo "from=$old"
was="$(git describe --tags --exact-match 2>/dev/null || git rev-parse HEAD)"
git fetch -q --tags origin || fail "could not reach GitHub for new versions"
tag="$(git tag -l 'pen-hand-v*' --sort=-v:refname | head -n 1)"
[ -n "$tag" ] || fail "no pen-hand release tags"
new="${tag#pen-hand-v}"
[ "$new" = "$old" ] && fail "already on $old"

rollback() {
  echo "Rolling back to $was: $1"
  git checkout -q "$was"
  "$HOME_DIR/venv/bin/pip" install -q --no-deps ./services/pen_hand && restart && wait_for "$old"
  fail "$1; rolled back to $(version || echo "$old, and the service is not answering")"
}

git checkout -q "$tag" || rollback "could not check out $tag"
"$HOME_DIR/venv/bin/pip" install -q --no-deps ./services/pen_hand || rollback "the new version did not install"
restart || rollback "the service could not be restarted"
wait_for "$new" || rollback "the service did not answer as $new after the update"
echo "to=$new"
