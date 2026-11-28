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

# Keep TLS certificates and fonts; Chrome installs its runtime libraries below.
RUN apt-get update && apt-get install -y \
    ca-certificates \
    fonts-noto-color-emoji \
    fonts-freefont-ttf \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# Copy build artifacts and production modules from builder stage
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

# The locked Playwright CLI installs Chrome stable via apt, including its runtime
# dependencies. Do not use --with-deps: its generic tools also install a display server.
# Suppress optional apt recommendations during installation so xdg-utils does not
# pull X11 utilities or a desktop terminal back into this headless image.
RUN printf 'APT::Install-Recommends "false";\n' > /etc/apt/apt.conf.d/99atlas-headless-build \
    && ./node_modules/.bin/playwright install chrome \
    && rm /etc/apt/apt.conf.d/99atlas-headless-build \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# Create necessary runtime directories and set ownership to 'node' non-root user
RUN mkdir -p /app/storage /app/logs /app/session_data && \
    chown -R node:node /app

# Switch to non-root user
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "const fs=require('fs');const age=Date.now()-Number(fs.readFileSync('/tmp/atlas-bot-heartbeat','utf8'));if(!Number.isFinite(age)||age>60000)process.exit(1)"

# Exec form forwards container signals directly to Node (Compose provides init).
CMD ["node", "dist/bundle/index.js"]
