import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
  hasMaterialUsageChange,
  isSnapshotDeployed,
  queryPublicWeeklyStatistics,
  queryWeekObservationCount,
  resolveWeeklyExport,
  triggerPagesBranchDeployment,
  waitForPublishedSnapshot
} from '../src/public-usage-refresh.js';

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = new Map();
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i];
    const value = rest[i + 1];
    if (!flag?.startsWith('--') || value === undefined) {
      throw new Error('Invalid CLI arguments');
    }
    options.set(flag.slice(2), value);
  }
  return { command, options };
}

function writeGithubOutput(entries) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const lines = Object.entries(entries).map(([key, value]) => `${key}=${String(value).replace(/[\r\n]/g, '')}\n`);
  appendFileSync(outputPath, lines.join(''), 'utf8');
}

async function runExport(options) {
  const outputPath = options.get('output');
  if (!outputPath) throw new Error('Usage: node scripts/refresh-public-usage.js export --output <file> [--previous <file>]');
  const sql = readFileSync(new URL('./select-public-usage.sql', import.meta.url), 'utf8');
  const queryResult = await queryPublicWeeklyStatistics({
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    databaseId: process.env.CENSUS_D1_DATABASE_ID,
    apiToken: process.env.CLOUDFLARE_API_TOKEN,
    sql
  });
  const resolved = await resolveWeeklyExport({
    queryResult,
    checkObservationCount: weekStart => queryWeekObservationCount({
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
      databaseId: process.env.CENSUS_D1_DATABASE_ID,
      apiToken: process.env.CLOUDFLARE_API_TOKEN,
      weekStart
    })
  });
  const previousPath = options.get('previous');
  const previousRaw = previousPath && existsSync(previousPath) ? readFileSync(previousPath, 'utf8') : '';
  if (resolved.skipped) {
    let deployNeeded = false;
    if (previousRaw.trim().length > 0) {
      let previousSnapshot;
      try { previousSnapshot = JSON.parse(previousRaw); } catch { /* ignore invalid previous snapshot */ }
      if (previousSnapshot && !(await isSnapshotDeployed({ snapshot: previousSnapshot }))) {
        writeFileSync(outputPath, `${JSON.stringify(previousSnapshot, null, 2)}\n`, { flag: 'wx' });
        deployNeeded = true;
      }
    }
    writeGithubOutput({
      changed: false,
      deploy_needed: deployNeeded,
      latest_complete_week: resolved.latest_complete_week,
      latest_status: 'missing'
    });
    console.log(
      `Skipped week ${resolved.latest_complete_week} (no observations recorded; keeping previous snapshot, deploy_needed=${deployNeeded})`
    );
    return;
  }
  const snapshot = resolved.snapshot;
  const changed = hasMaterialUsageChange(previousRaw, snapshot);
  const snapshotToPublish = changed ? snapshot : JSON.parse(previousRaw);
  const deployNeeded = changed || !(await isSnapshotDeployed({ snapshot: snapshotToPublish }));
  const latestStatus = snapshotToPublish.weeks.at(-1)?.status ?? 'unknown';

  writeFileSync(outputPath, `${JSON.stringify(snapshotToPublish, null, 2)}\n`, { flag: 'wx' });
  writeGithubOutput({
    changed,
    deploy_needed: deployNeeded,
    latest_complete_week: snapshotToPublish.latest_complete_week,
    latest_status: latestStatus
  });
  console.log(
    `Exported week ${snapshotToPublish.latest_complete_week} (status=${latestStatus}, changed=${changed}, deploy_needed=${deployNeeded})`
  );
}

async function runWait(options) {
  const expectedPath = options.get('expected');
  if (!expectedPath) throw new Error('Usage: node scripts/refresh-public-usage.js wait --expected <file>');
  const expectedSnapshot = JSON.parse(readFileSync(expectedPath, 'utf8'));
  const result = await waitForPublishedSnapshot({ expectedSnapshot });
  console.log(`Snapshot ${result.latest_complete_week} (${result.generated_at}) visible after ${result.attempts} attempt(s)`);
}

async function runDeploy() {
  const deployment = await triggerPagesBranchDeployment({
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    projectName: process.env.PAGES_PROJECT || 'pipelineframework',
    branch: process.env.PAGES_BRANCH || 'release-docs',
    apiToken: process.env.CLOUDFLARE_API_TOKEN
  });
  console.log(`Triggered Cloudflare Pages deployment ${deployment.id || '(no id)'}`);
}

try {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (command === 'export') await runExport(options);
  else if (command === 'wait') await runWait(options);
  else if (command === 'deploy') await runDeploy();
  else throw new Error('Expected command: export | wait | deploy');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
