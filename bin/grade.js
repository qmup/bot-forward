const { runGradeJob } = require("../src/picks/job");

const dryRun = process.argv.includes("--dry-run");

runGradeJob({ dryRun })
  .then((result) => {
    console.log("Grade job done:", JSON.stringify({
      pending: result.pending,
      graded: result.graded,
      sent: result.sent,
    }));
    process.exit(0);
  })
  .catch((err) => {
    console.error("Grade job failed:", err?.stack || err?.message || err);
    process.exit(1);
  });
