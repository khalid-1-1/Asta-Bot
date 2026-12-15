/**
 * ecosystem.config.cjs
 * -----------------------------------------------------------------------
 * Stage 7-8 FINAL (Production VPS + Deployment).
 *
 * Runs ONE PM2 process: the Supervisor (index.js). It is NOT one PM2
 * process per WhatsApp account - AccountManager already forks/manages
 * one child worker process per account internally (see
 * core/account/AccountManager.js). Adding a second layer of
 * per-account process management here would fight the existing
 * Supervisor/Worker architecture and double the restart logic
 * (see item #15 in docs/STAGE_7_8_FINAL.md).
 *
 * Usage:
 *   pm2 start ecosystem.config.cjs --env production
 *   pm2 save && pm2 startup     # persist across reboots
 *   pm2 logs asta-bot
 *   pm2 restart asta-bot
 *
 * All real configuration (ports, host, secrets) stays in .env - this
 * file only tells PM2 HOW to run and supervise the process, not what
 * it should do at runtime.
 */

module.exports = {
  apps: [
    {
      name: 'asta-bot',
      script: 'index.js',
      cwd: __dirname,
      interpreter: 'node',
      // Single instance: the Supervisor itself is not designed to be
      // horizontally scaled - it owns the ONE central Dashboard (Stage
      // 7-8.1: served from this process, never from a Worker) and the
      // control-socket for this host. Scale by adding more accounts, not more
      // Supervisor instances.
      instances: 1,
      exec_mode: 'fork',

      // Crash isolation already happens INSIDE the Supervisor (per
      // account, with its own backoff - see AccountManager). This
      // outer restart is only for the Supervisor process itself
      // dying outright (uncaught exception, OOM kill, etc).
      autorestart: true,
      max_restarts: 15,
      min_uptime: '15s',
      restart_delay: 3000,
      // Prevents an unbounded crash-restart loop from hammering the
      // host (Stage 7-8 §13/§15 requirement).
      exp_backoff_restart_delay: 1000,

      // Graceful shutdown: give index.js's own SIGINT/SIGTERM handler
      // (see index.js's shutdown()) time to stop workers, close the
      // dashboard and the control socket cleanly before PM2 SIGKILLs.
      kill_timeout: 10000,
      wait_ready: false,

      max_memory_restart: '1024M',

      env: {
        NODE_ENV: 'development',
      },
      env_production: {
        NODE_ENV: 'production',
      },

      // PM2's own log files. Application-level per-account/dashboard
      // logs are handled separately - see logrotate/asta-bot and
      // docs/STAGE_7_8_FINAL.md §17.
      out_file: './logs/pm2-out.log',
      error_file: './logs/pm2-error.log',
      merge_logs: true,
      time: true,
    },
  ],
};
