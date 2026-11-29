#!/bin/sh
# Start a paddock space: session D-Bus with the accessibility bus, the
# screen-relay desktop, one shared cua-driver daemon, then paddockd in front.
set -eu

export PADDOCK_DATA="${PADDOCK_DATA:-/data}"
export PADDOCK_RUN=/tmp/paddock
mkdir -p "$PADDOCK_RUN" "$PADDOCK_DATA/home"
chmod 700 "$PADDOCK_RUN"

# App settings and data persist on the volume. The rest of HOME (screen-relay's
# engine and state) comes from the image, so an image upgrade upgrades it.
for d in .config .local/share .pki; do
  mkdir -p "$PADDOCK_DATA/home/$d" "$(dirname "$HOME/$d")"
  if [ ! -L "$HOME/$d" ]; then
    if [ -d "$HOME/$d" ]; then cp -an "$HOME/$d/." "$PADDOCK_DATA/home/$d/" 2>/dev/null || true; rm -rf "$HOME/$d"; fi
    ln -s "$PADDOCK_DATA/home/$d" "$HOME/$d"
  fi
done

# Accessibility: GTK and Chromium publish their trees on the AT-SPI bus, which
# cua-driver reads over the session bus.
eval "$(dbus-launch --sh-syntax)"
export DBUS_SESSION_BUS_ADDRESS
export GTK_MODULES=gail:atk-bridge NO_AT_BRIDGE=0 ACCESSIBILITY_ENABLED=1

# 2400x1500 at 1.5x by default: pages lay out like 1600x1000 but images and
# text stay sharp on Retina viewers. Without a GPU, measured while scrolling:
# 1x ~45 fps but soft, 1.5x ~25 fps, 2x ~9 fps. Lighter: --resolution
# 1600x1000 --scale 1.
export PADDOCK_SCALE="${PADDOCK_SCALE:-1.5}"
export SCREEN_RELAY_RESOLUTION="${PADDOCK_RESOLUTION:-2400x1500}"
screen-relay up -d --json > "$PADDOCK_RUN/relay-up.json"

# Adopt the desktop session's environment (display, X authority, its D-Bus and
# XDG dirs) so cua-driver and every app we launch live in the same session.
screen-relay status --json | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  const j=JSON.parse(s).session, env={...(j.environment||{}), DISPLAY:j.display, XAUTHORITY:j.xauthority};
  for (const [k,v] of Object.entries(env)) if (v) process.stdout.write(`export ${k}=${JSON.stringify(String(v))}\n`);
})' > "$PADDOCK_RUN/session.env"
. "$PADDOCK_RUN/session.env"
# The XFCE session starts the accessibility bus; make sure toolkits publish to it.
dbus-send --session --dest=org.a11y.Bus /org/a11y/bus org.freedesktop.DBus.Properties.Set string:org.a11y.Status string:IsEnabled variant:boolean:true 2>/dev/null || true

# Scale the desktop itself (panel, GTK apps) to match.
# GTK only scales by whole numbers; fractional scales (1.5) go through DPI.
if [ "$PADDOCK_SCALE" != "1" ]; then
  gdk_scale=$(awk -v s="$PADDOCK_SCALE" 'BEGIN { printf "%d", (s == int(s)) ? s : 1 }')
  dpi=$(awk -v s="$PADDOCK_SCALE" -v g="$gdk_scale" 'BEGIN { printf "%d", 96 * s / g }')
  xfconf-query -c xsettings -p /Gdk/WindowScalingFactor -n -t int -s "$gdk_scale" 2>/dev/null || true
  xfconf-query -c xsettings -p /Xft/DPI -n -t int -s "$((dpi * 1024))" 2>/dev/null || xfconf-query -c xsettings -p /Xft/DPI -n -t int -s "$dpi" 2>/dev/null || true
fi

cua-driver telemetry disable >/dev/null 2>&1 || true
cua-driver serve --socket "$PADDOCK_RUN/cua.sock" --pid-file "$PADDOCK_RUN/cua.pid" \
  --grant existing-profile >"$PADDOCK_RUN/cua-driver.log" 2>&1 &

exec node /opt/paddockd/src/main.js
