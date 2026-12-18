// Isolate the reader from Jest, fixture construction and other suites. The
// parent checks the effective V8 limit as well as the resulting values.
// Mode 'counts' reports only how many rows and headers came back, so a large
// result is not serialised inside the capped heap or through the pipe.
const fs = require('node:fs');
const { getHeapStatistics } = require('node:v8');
const { readWorkbook } = require('../../src/services/parser.service');
const { measureBudget } = require('./budget');

async function run() {
  const workbook = fs.readFileSync(0);
  const outcome = await measureBudget(() => readWorkbook(workbook));
  if (outcome.error) throw outcome.error;
  if (process.argv[2] === 'counts') {
    outcome.result = { rows: outcome.result.rows.length, headers: outcome.result.headers.length };
  }
  const heapLimitMb = getHeapStatistics().heap_size_limit / (1024 * 1024);
  process.stdout.write(JSON.stringify({ ...outcome, heapLimitMb }));
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
