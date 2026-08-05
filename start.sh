#!/bin/bash

# Clean up Xvfb leftover lock and socket files from previous runs
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99

# Start Xvfb in background
Xvfb :99 -screen 0 1366x768x24 -ac +extension RANDR &
export DISPLAY=:99

# Docker is the process supervisor; exec gives Node the container signals.
exec node dist/bundle/index.js
