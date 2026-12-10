#!/usr/bin/env bash
# Run the Linux tray icon for real, on a machine with no screen.
#
# A server has no desktop, so this starts a throwaway container (Debian with GTK, the AppIndicator
# library, a virtual display and a session bus), runs the tray in it against the SAMPLE list of
# the todo service running on this machine, and presses its menu the way a status bar would.
# The sample list is reset before and after. Your real list is never touched.
#
#   tools/tray-smoke.sh                               needs docker, and the todo service on 127.0.0.1:8790
#   TRAY_SMOKE_BASE=ubuntu:26.04 tools/tray-smoke.sh  the same on another system (default debian:trixie-slim)
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
base="${TRAY_SMOKE_BASE:-debian:trixie-slim}"
image="todo-tray-smoke-$(echo "$base" | tr -c 'a-z0-9\n' '-')"
docker build -q -t "$image" --build-arg BASE="$base" - >/dev/null <<'DOCKERFILE'
ARG BASE
FROM ${BASE}
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      python3 python3-gi gir1.2-gtk-3.0 gir1.2-ayatanaappindicator3-0.1 \
      xvfb xauth dbus dbus-x11 xdotool libnotify-bin procps ca-certificates >/dev/null \
    && rm -rf /var/lib/apt/lists/*
DOCKERFILE
# --init: without it the virtual display helper is process 1 in the container and waits for ever.
exec timeout 240 docker run --rm --init --network host \
  -v "$here/public/linux:/tray:ro" -v "$here/tools:/tools:ro" \
  "$image" \
  xvfb-run -a dbus-run-session -- python3 -B /tools/tray-smoke.py "${1:-http://127.0.0.1:8790/demo}" /tray/todo-tray.py
