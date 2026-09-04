#!/bin/bash

set -euo pipefail

DISPLAY_NUMBER="${ATLAS_DISPLAY_NUMBER:-99}"
DISPLAY_WIDTH="${ATLAS_REMOTE_DESKTOP_WIDTH:-1366}"
DISPLAY_HEIGHT="${ATLAS_REMOTE_DESKTOP_HEIGHT:-768}"
DISPLAY_DEPTH="${ATLAS_REMOTE_DESKTOP_DEPTH:-24}"
REMOTE_DESKTOP_ENABLED="${ATLAS_REMOTE_DESKTOP_ENABLED:-true}"
export DISPLAY=":${DISPLAY_NUMBER}"

# Clean up Xvfb leftover lock and socket files from previous runs
rm -f "/tmp/.X${DISPLAY_NUMBER}-lock" "/tmp/.X11-unix/X${DISPLAY_NUMBER}"

# Start Xvfb in background
Xvfb "$DISPLAY" -screen 0 "${DISPLAY_WIDTH}x${DISPLAY_HEIGHT}x${DISPLAY_DEPTH}" -ac +extension RANDR &

for _ in $(seq 1 50); do
  if xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done

if ! xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then
  echo "Xvfb failed to start on ${DISPLAY}" >&2
  exit 1
fi

openbox >/tmp/openbox.log 2>&1 &
for _ in $(seq 1 50); do
  if xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q "window id"; then
    break
  fi
  sleep 0.1
done
tint2 -c /app/tint2rc >/tmp/tint2.log 2>&1 &

if [ "$REMOTE_DESKTOP_ENABLED" = "true" ]; then
  if [ -z "${ATLAS_REMOTE_DESKTOP_PASSWORD:-}" ]; then
    echo "ATLAS_REMOTE_DESKTOP_PASSWORD is required when remote desktop is enabled" >&2
    exit 1
  fi

  VNC_PASSWORD_FILE="/tmp/atlas-x11vnc.pass"
  x11vnc -storepasswd "$ATLAS_REMOTE_DESKTOP_PASSWORD" "$VNC_PASSWORD_FILE" >/dev/null
  chmod 600 "$VNC_PASSWORD_FILE"
  x11vnc \
    -display "$DISPLAY" \
    -rfbauth "$VNC_PASSWORD_FILE" \
    -rfbport 5900 \
    -listen 127.0.0.1 \
    -forever \
    -noshared \
    -xdamage \
    -repeat \
    >/tmp/x11vnc.log 2>&1 &

  websockify --web=/usr/share/novnc 0.0.0.0:6080 127.0.0.1:5900 \
    >/tmp/websockify.log 2>&1 &
  echo "noVNC remote desktop started on container port 6080"
else
  echo "noVNC remote desktop is disabled"
fi

# Docker is the process supervisor; exec gives Node the container signals.
exec node dist/bundle/index.js
