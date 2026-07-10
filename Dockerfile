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
# - xvfb: virtual framebuffer for headed Chrome
# - dbus-x11: dbus support for Chrome stability
# - fonts-noto-color-emoji & fonts-freefont-ttf: fonts for correct web page rendering
RUN apt-get update && apt-get install -y \
    xvfb \
    dbus-x11 \
    fonts-noto-color-emoji \
    fonts-freefont-ttf \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# Install PM2 globally
RUN npm install -g pm2

# Install Google Chrome and its OS dependencies using Playwright CLI
# Note: Playwright requires root privileges to install apt-get packages.
RUN npx playwright install --with-deps chrome

# Copy build artifacts and production modules from builder stage
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

# Create necessary runtime directories and set ownership to 'node' non-root user
RUN mkdir -p /app/storage /app/logs /app/session_data && \
    chown -R node:node /app

# Switch to non-root user
USER node

# Run atlas-bot inside virtual framebuffer display buffer (Xvfb) using PM2 runtime
CMD ["xvfb-run", "--server-args=-screen 0 1366x768x24 -ac", "pm2-runtime", "start", "dist/bundle/index.js", "--name", "atlas-bot"]
