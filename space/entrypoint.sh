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

# HiDPI by default: a 2880x1800 screen drawn at 2x looks like 1440x900, but
# stays sharp on Retina viewers instead of being stretched. PADDOCK_SCALE=1
# with PADDOCK_RESOLUTION=1600x1000 gives the old, lighter setup.
export PADDOCK_SCALE="${PADDOCK_SCALE:-2}"
export SCREEN_RELAY_RESOLUTION="${PADDOCK_RESOLUTION:-2880x1800}"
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
if [ "$PADDOCK_SCALE" != "1" ]; then
  xfconf-query -c xsettings -p /Gdk/WindowScalingFactor -n -t int -s "$PADDOCK_SCALE" 2>/dev/null || true
  xfconf-query -c xsettings -p /Xft/DPI -n -t int -s $((96 * PADDOCK_SCALE)) 2>/dev/null || true
fi

cua-driver telemetry disable >/dev/null 2>&1 || true
cua-driver serve --socket "$PADDOCK_RUN/cua.sock" --pid-file "$PADDOCK_RUN/cua.pid" \
  --grant existing-profile >"$PADDOCK_RUN/cua-driver.log" 2>&1 &

exec node /opt/paddockd/src/main.js
