#!/usr/bin/env bash
# Renders the site icon into assets/ at every size used. Re-run only when the icon changes.
set -euo pipefail
cd "$(dirname "$0")/.."
CHROME="${CHROME:-google-chrome}"
render_icon() {
  local size="$1" name="$2" purpose="${3:-any}"
  "$CHROME" --headless=new --disable-gpu --no-sandbox --hide-scrollbars --default-background-color=00000000 \
    --window-size=${size},${size} --virtual-time-budget=4000 \
    --screenshot="$PWD/assets/${name}.png" "file://$PWD/scripts/icon-card.html?purpose=${purpose}" 2>/dev/null
  if [[ "$purpose" == maskable ]]; then
    convert "$PWD/assets/${name}.png" "PNG32:$PWD/assets/${name}.png"
  fi
  echo "assets/${name}.png"
}
for size in 512 192 180 48 32; do
  render_icon "$size" "icon-${size}"
done
for size in 512 192; do
  render_icon "$size" "icon-maskable-${size}" maskable
done
render_icon 192 icon-monochrome-192 monochrome
