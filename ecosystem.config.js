// PM2 ecosystem for courthive-rankings. Sibling pattern to AMS / persons —
// each sister service owns its own config rather than being added to CFS's
// ecosystem.config.js.
//
// From a checkout: `pm2 start ecosystem.config.js`. A release-directory deploy
// runs the same command from the release dir (cwd resolves the script relative
// to where you ran `pm2 start`).
//
// rankings reads its .env via @nestjs/config's ConfigModule.forRoot(), so no
// `node_args: '--env-file=.env'` is needed (that would double-load).

module.exports = {
  apps: [
    {
      name: 'CourtHive-Rankings',
      script: 'build/main.js',
      watch: false,
      kill_timeout: 5000,
      env: {
        NODE_ENV: process.env.NODE_ENV || 'production',
      },
    },
  ],
};
