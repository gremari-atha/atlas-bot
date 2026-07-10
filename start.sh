#!/bin/bash

# Start Xvfb in background
Xvfb :99 -screen 0 1366x768x24 -ac +extension RANDR &
export DISPLAY=:99

# Run PM2 runtime
pm2-runtime start dist/bundle/index.js --name "atlas-bot"
