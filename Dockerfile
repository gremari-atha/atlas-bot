# Stage 1: Build dependencies and compile bot
FROM node:20-bookworm-slim AS builder

# Install build dependencies for better-sqlite3 (native C++ addon)
RUN apt-get update && apt-get install -y \
    build-essential \
    python3 \
    make \
    g++ \
    --no-install-recommends && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies including devDependencies for compilation
RUN npm ci

# Copy source code and config
COPY tsconfig.json ./
COPY biome.json ./
COPY src/ ./src/
COPY scripts/ ./scripts/

# Build the TypeScript application
RUN npm run build


# Stage 2: Final runtime image
FROM node:20-bookworm-slim

# Set environment variables
ENV NODE_ENV=production
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

# Install system dependencies for running Chrome and native Node modules
RUN apt-get update && apt-get install -y \
    wget \
    gnupg \
    ca-certificates \
    apt-transport-https \
    curl \
    unzip \
    build-essential \
    python3 \
    make \
    g++ \
    --no-install-recommends

# Install Google Chrome Stable
RUN wget -q -O - https://dl-ssl.google.com/linux/linux_signing_key.pub | apt-key add - && \
    echo "deb [arch=amd64] http://dl.google.com/linux/chrome/deb/ stable main" >> /etc/apt/sources.list.d/google.list && \
    apt-get update && apt-get install -y \
    google-chrome-stable \
    --no-install-recommends && \
    rm -rf /var/lib/apt/lists/*

# Install PM2 globally to manage the process and auto-restart inside container
RUN npm install -g pm2

WORKDIR /app

# Copy built app and dependencies from builder stage
COPY package*.json ./
RUN npm ci --only=production

COPY --from=builder /app/dist ./dist
COPY config.example.toml ./config.example.toml

# Create directories for data and logs, owned by the node user
RUN mkdir -p storage session_data logs && \
    chown -R node:node /app

# Switch to non-root user
USER node

# Start the application using pm2-runtime (specifically designed for Docker containers)
CMD ["pm2-runtime", "start", "dist/bundle/index.js", "--name", "atlas-bot"]
