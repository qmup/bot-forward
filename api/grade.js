const { scheduledHandler } = require("../src/http");
const { runGradeJob } = require("../src/picks/job");

module.exports = scheduledHandler("pick-grader", async () => {
  const { pending, graded, sent } = await runGradeJob();
  return { pending, graded, sent };
});
