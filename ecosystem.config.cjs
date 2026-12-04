module.exports = {
  apps: [
    {
      name: "atlas-bot-dev",
      script: "src/launcher.ts",
      interpreter: "node",
      node_args: "--import tsx",
      args: "--watch",
      env: {
        NODE_ENV: "development",
      },
      // Atlas launcher owns hot reload and requested restarts. PM2 watches only
      // the launcher process, not a separate tsx watcher.
      autorestart: true,
      shutdown_with_message: true,
      kill_timeout: 720000,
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
      shutdown_with_message: true,
      kill_timeout: 720000,
      max_memory_restart: "1G",
    },
  ],
};
