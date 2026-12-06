#!/usr/bin/env bash
# First install of pen-hand on the Rock 5C (or any Linux box with Python 3.11+ and systemd). Safe to run again.
#
#   bash install.sh pen-hand-v0.1.0
#
# 1. checks out that tag of the plugin repo into ~/pen-hand/src
# 2. makes ~/pen-hand/venv with CPU torch and the service package
# 3. downloads the weights once into ~/pen-hand/models and checks them against weights.sha256
# 4. makes the token (~/pen-hand/token, mode 0600) if there is none
# 5. installs, enables and starts pen-hand.service (needs sudo)
# Updates after this go through ha-lab's update-pen-hand.sh (Home Assistant's Install).
set -euo pipefail
TAG="${1:?usage: install.sh pen-hand-v<version>}"
HOME_DIR="${PEN_HAND_HOME:-$HOME/pen-hand}"
REPO="${PEN_HAND_REPO:-https://github.com/Navazdeen/octorpint-plugin.git}"
RELEASE="https://github.com/greydanus/pengpt/releases/download/models-2026-11-16"

mkdir -p "$HOME_DIR/models"
if [ -d "$HOME_DIR/src/.git" ]; then
  git -C "$HOME_DIR/src" fetch -q --tags origin
else
  git clone -q --filter=blob:none --no-checkout "$REPO" "$HOME_DIR/src"
fi
git -C "$HOME_DIR/src" checkout -q "$TAG"
SVC="$HOME_DIR/src/services/pen_hand"
echo "source: $TAG"

[ -x "$HOME_DIR/venv/bin/python" ] || python3 -m venv "$HOME_DIR/venv"
"$HOME_DIR/venv/bin/pip" install -q --upgrade pip
"$HOME_DIR/venv/bin/python" -c "import torch" 2>/dev/null \
  || "$HOME_DIR/venv/bin/pip" install -q --index-url https://download.pytorch.org/whl/cpu torch
"$HOME_DIR/venv/bin/pip" install -q "$SVC"
echo "venv: $("$HOME_DIR/venv/bin/python" -c 'import pen_hand, torch; print("pen-hand", pen_hand.__version__, "torch", torch.__version__)')"

cd "$HOME_DIR/models"
while read -r sum name; do
  if ! echo "$sum  $name" | sha256sum -c --status 2>/dev/null; then
    echo "downloading $name"
    curl -fsSL -o "$name.part" "$RELEASE/$name"
    echo "$sum  $name.part" | sha256sum -c --status || { rm -f "$name.part"; echo "$name: checksum mismatch" >&2; exit 1; }
    mv "$name.part" "$name"
  fi
done < "$SVC/weights.sha256"
echo "weights: checked"

"$HOME_DIR/venv/bin/python" -c "from pen_hand.server import load_token; load_token('$HOME_DIR')" >/dev/null
echo "token: $HOME_DIR/token"

sed -e "s|@USER@|$(id -un)|g" -e "s|@HOME@|$HOME|g" "$SVC/systemd/pen-hand.service" \
  | sudo tee /etc/systemd/system/pen-hand.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable -q pen-hand.service
sudo systemctl restart pen-hand.service
for _ in $(seq 60); do
  curl -fsS -m 3 http://127.0.0.1:8765/health 2>/dev/null && echo && exit 0
  sleep 1
done
echo "pen-hand did not answer on port 8765: journalctl -u pen-hand" >&2
exit 1
