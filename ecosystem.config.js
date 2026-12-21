module.exports = {
  apps: [
    {
      name: "forward-bot",
      script: "bin/forward.js",
      cwd: __dirname,
    },
    {
      name: "pick-grader",
      script: "bin/grade.js",
      cwd: __dirname,
      cron_restart: "*/15 18-23,0-5 * * *",
      autorestart: false,
    },
  ],
};
