#!/bin/bash

# Clean up Xvfb leftover lock and socket files from previous runs
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99

# Start Xvfb in background
Xvfb :99 -screen 0 1366x768x24 -ac +extension RANDR &
export DISPLAY=:99

# Run PM2 runtime
pm2-runtime start dist/bundle/index.js --name "atlas-bot"
