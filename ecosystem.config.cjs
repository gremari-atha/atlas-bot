module.exports = {
  apps: [
    {
      name: "atlas-bot-dev",
      script: "npx",
      args: "tsx watch src/main.ts",
      env: {
        NODE_ENV: "development",
      },
      // Since tsx watch handles hot-reloads internally, PM2 doesn't need to watch files.
      // But PM2 will still auto-restart the process if it exits with process.exit(0).
      autorestart: true,
      max_memory_restart: "1G",
    },
    {
      name: "atlas-bot-prod",
      script: "dist/bundle/index.js",
      env: {
        NODE_ENV: "production",
        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
      },
      autorestart: true,
      max_memory_restart: "1G",
    },
  ],
};
