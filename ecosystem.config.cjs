require('./src/runtime-env').loadRuntimeEnv();

// =============================================================================
// Port Configuration - All ports defined here as single source of truth
// =============================================================================
const PORTS = {
  API: 5570, // Express API server + static admin UI (gateway)
  UI: 5571, // Vite dev server (admin UI development)
  COINBASE_IPC: 5572, // Coinbase engine IPC WebSocket
  GEMINI_IPC: 5573, // Gemini engine IPC WebSocket
  CRYPTOCOM_IPC: 5574, // Crypto.com engine IPC WebSocket
};

// PM2 SIGTERM->SIGKILL grace for exchange engines. Must stay above the engines'
// in-process force-exit watchdog (SHUTDOWN_WATCHDOG_MS in engines/exchange-engine.js)
// and below the Docker stop_grace_period. PM2's 1600ms default would SIGKILL mid-save.
const ENGINE_KILL_TIMEOUT_MS = 25000;

// PM2 restarts a process whose memory exceeds this. At 512M the gateway was
// restarted by full backups and by an UpDown source switch (~600 MB peaks), and a
// live engine once at ~540 MB, which interrupts trading. Leave wide headroom.
const MAX_MEMORY_RESTART = "4G";

module.exports = {
  PORTS, // Export for other configs to reference

  apps: [
    {
      name: "critical-mass",
      script: "server.js",
      cwd: __dirname,
      interpreter: "node",
      env: {
        NODE_ENV: "production",
        PORT: PORTS.API,
        COINBASE_IPC_PORT: PORTS.COINBASE_IPC,
        GEMINI_IPC_PORT: PORTS.GEMINI_IPC,
        CRYPTOCOM_IPC_PORT: PORTS.CRYPTOCOM_IPC,
        OPERATOR_BOOTSTRAP_SECRET: process.env.OPERATOR_BOOTSTRAP_SECRET,
        OPERATOR_BOOTSTRAP_SECRET_FILE: process.env.OPERATOR_BOOTSTRAP_SECRET_FILE,
        NODE_OPTIONS: "--dns-result-order=ipv4first", // Force IPv4 for API stability (IPv6 rotates)
      },
      watch: false,
      autorestart: true,
      max_restarts: 10,
      min_uptime: "10s",
      restart_delay: 5000,
      kill_timeout: 35000, // Gateway drain deadline is 30s; leave time for its exit.
      max_memory_restart: MAX_MEMORY_RESTART,
      out_file: "./logs/critical-mass-out.log",
      error_file: "./logs/critical-mass-error.log",
      log_date_format: "YYYY-MM-DD HH:mm:ss",
      merge_logs: true,
    },
    {
      name: "critical-mass-coinbase",
      script: "engines/exchange-engine.js",
      cwd: __dirname,
      interpreter: "node",
      env: {
        NODE_ENV: "production",
        EXCHANGE_NAME: "coinbase",
        EXCHANGE_IPC_PORT: PORTS.COINBASE_IPC,
        NODE_OPTIONS: "--dns-result-order=ipv4first",
      },
      watch: false,
      autorestart: true,
      max_restarts: 10,
      min_uptime: "10s",
      restart_delay: 5000,
      kill_timeout: ENGINE_KILL_TIMEOUT_MS,
      max_memory_restart: MAX_MEMORY_RESTART,
      out_file: "./logs/critical-mass-coinbase-out.log",
      error_file: "./logs/critical-mass-coinbase-error.log",
      log_date_format: "YYYY-MM-DD HH:mm:ss",
      merge_logs: true,
    },
    {
      name: "critical-mass-gemini",
      script: "engines/gemini-engine.js",
      cwd: __dirname,
      interpreter: "node",
      env: {
        NODE_ENV: "production",
        GEMINI_IPC_PORT: PORTS.GEMINI_IPC,
        NODE_OPTIONS: "--dns-result-order=ipv4first",
      },
      watch: false,
      autorestart: true,
      max_restarts: 10,
      min_uptime: "10s",
      restart_delay: 5000,
      kill_timeout: ENGINE_KILL_TIMEOUT_MS,
      max_memory_restart: MAX_MEMORY_RESTART,
      out_file: "./logs/critical-mass-gemini-out.log",
      error_file: "./logs/critical-mass-gemini-error.log",
      log_date_format: "YYYY-MM-DD HH:mm:ss",
      merge_logs: true,
    },
    {
      name: "critical-mass-cryptocom",
      script: "engines/cryptocom-engine.js",
      cwd: __dirname,
      interpreter: "node",
      env: {
        NODE_ENV: "production",
        CRYPTOCOM_IPC_PORT: PORTS.CRYPTOCOM_IPC,
        NODE_OPTIONS: "--dns-result-order=ipv4first",
      },
      watch: false,
      autorestart: true,
      max_restarts: 10,
      min_uptime: "10s",
      restart_delay: 5000,
      kill_timeout: ENGINE_KILL_TIMEOUT_MS,
      max_memory_restart: MAX_MEMORY_RESTART,
      out_file: "./logs/critical-mass-cryptocom-out.log",
      error_file: "./logs/critical-mass-cryptocom-error.log",
      log_date_format: "YYYY-MM-DD HH:mm:ss",
      merge_logs: true,
    },
    ...(process.env.CRITICAL_MASS_DEV_UI === "1" ? [{
      name: "critical-mass-ui",
      script: `${__dirname}/admin/node_modules/vite/bin/vite.js`,
      cwd: `${__dirname}/admin`,
      interpreter: "node",
      args: ["--host", "0.0.0.0", "--port", String(PORTS.UI)],
      env: {
        NODE_ENV: "development",
        VITE_PORT: PORTS.UI,
        VITE_API_PORT: PORTS.API,
      },
      watch: false,
      autorestart: true,
      max_restarts: 5,
      min_uptime: "10s",
    }] : []),
  ].map(app => app.env.NODE_ENV === "production" ? { ...app, env_production: app.env } : app),
};
