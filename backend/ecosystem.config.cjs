module.exports = {
  apps: [
    {
      name: 'codeexam-backend',
      script: './server.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      ignore_watch: ['node_modules', 'data', 'data/**', 'logs', '*.log'],
      max_memory_restart: '512M',
      min_uptime: '5000',
      max_restarts: 10,
      restart_delay: 2000,
      kill_timeout: 5000,
    },
  ],
};
