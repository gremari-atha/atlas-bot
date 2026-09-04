# ============================================================
# Stage 1: Build stage
# ============================================================
FROM node:24-bookworm AS builder

WORKDIR /app

# Copy package descriptors
COPY package*.json ./

# Install full dependencies (including devDependencies)
RUN npm ci

# Copy source code and build
COPY . .
RUN npm run build

# Remove development dependencies to keep production modules clean
RUN npm prune --omit=dev


# ============================================================
# Stage 2: Runtime stage
# ============================================================
FROM node:24-bookworm-slim

WORKDIR /app

# Set production environment
ENV NODE_ENV=production

# Install system dependencies:
# - xvfb/openbox/tint2: shared graphical desktop and window taskbar for headed Chrome
# - x11vnc/noVNC/websockify: localhost-only browser-based remote management
# - dbus-x11: dbus support for Chrome stability
# - fonts-noto-color-emoji & fonts-freefont-ttf: fonts for correct web page rendering
RUN apt-get update && apt-get install -y \
    xvfb \
    openbox \
    tint2 \
    x11vnc \
    novnc \
    websockify \
    x11-utils \
    dbus-x11 \
    fonts-noto-color-emoji \
    fonts-freefont-ttf \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# Pre-create X11 socket directory with correct permissions so Xvfb can run as non-root
RUN mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix

# Copy build artifacts and production modules from builder stage
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

# Install the Chrome version matching the application's locked Playwright CLI.
RUN ./node_modules/.bin/playwright install --with-deps chrome

COPY start.sh ./start.sh
COPY tint2rc ./tint2rc

# Create necessary runtime directories and set ownership to 'node' non-root user
RUN mkdir -p /app/storage /app/logs /app/session_data && \
    chown -R node:node /app

# Switch to non-root user
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "const fs=require('fs');const age=Date.now()-Number(fs.readFileSync('/tmp/atlas-bot-heartbeat','utf8'));if(!Number.isFinite(age)||age>60000)process.exit(1)"

# Run startup script
CMD ["./start.sh"]
