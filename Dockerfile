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

# Firefox runtime libraries on Debian 12 (Playwright 1.61.1), plus Mesa's
# software renderer. Install explicitly: install-deps also brings in Xvfb.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    fonts-noto-color-emoji \
    fonts-freefont-ttf \
    libasound2 \
    libatk1.0-0 \
    libavcodec59 \
    libcairo-gobject2 \
    libcairo2 \
    libdbus-1-3 \
    libdbus-glib-1-2 \
    libfontconfig1 \
    libfreetype6 \
    libgdk-pixbuf-2.0-0 \
    libglib2.0-0 \
    libgtk-3-0 \
    libharfbuzz0b \
    libpango-1.0-0 \
    libpangocairo-1.0-0 \
    libx11-6 \
    libx11-xcb1 \
    libxcb-shm0 \
    libxcb1 \
    libxcomposite1 \
    libxcursor1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxi6 \
    libxrandr2 \
    libxrender1 \
    libxtst6 \
    libgl1 \
    libgl1-mesa-dri \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# Copy build artifacts and production modules from builder stage
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

# Create necessary runtime directories and set ownership to 'node' non-root user
RUN mkdir -p /app/storage /app/logs /app/session_data && \
    chown -R node:node /app

# Switch to non-root user
USER node

# Fetch the package-paired browser and fingerprint data at build time, into the
# same non-root user's cache used at runtime. No first-launch download needed.
RUN ./node_modules/.bin/camoufox fetch

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "const fs=require('fs');const path=require('path').join(require('os').tmpdir(),'atlas-bot-heartbeat');const age=Date.now()-Number(fs.readFileSync(path,'utf8'));if(!Number.isFinite(age)||age>60000)process.exit(1)"

# Exec form signals the Node launcher, which drains its worker over IPC.
# Compose provides init; requested bot restarts do not need a container restart.
CMD ["node", "dist/bundle/index.js"]
