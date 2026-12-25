import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hasMaterialUsageChange,
  isSnapshotDeployed,
  queryPublicWeeklyStatistics,
  queryWeekObservationCount,
  resolveWeeklyExport,
  snapshotAssetHash,
  triggerPagesBranchDeployment,
  waitForPublishedSnapshot
} from '../src/public-usage-refresh.js';

const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const DATABASE_ID = '11111111-2222-3333-4444-555555555555';

test('queryPublicWeeklyStatistics validates inputs and extracts Cloudflare D1 results', async () => {
  let captured;
  const fakeFetch = async (url, init) => {
    captured = { url, init };
    return new Response(JSON.stringify({
      success: true,
      result: [{ success: true, results: [{ week_start: '2026-11-30', statistics_json: '{}' }] }]
    }), { status: 200 });
  };

  const result = await queryPublicWeeklyStatistics({
    accountId: ACCOUNT_ID,
    databaseId: DATABASE_ID,
    apiToken: 'test-token',
    sql: 'SELECT week_start, statistics_json FROM public_weekly_statistics;',
    fetchImpl: fakeFetch
  });

  assert.equal(captured.url, `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}/query`);
  assert.equal(captured.init.method, 'POST');
  assert.equal(captured.init.redirect, 'error');
  assert.equal(result.length, 1);
  assert.equal(result[0].results[0].week_start, '2026-11-30');

  await assert.rejects(
    queryPublicWeeklyStatistics({ accountId: 'bad', databaseId: DATABASE_ID, apiToken: 't', sql: 'SELECT 1;', fetchImpl: fakeFetch }),
    /Invalid Cloudflare account ID/
  );
  await assert.rejects(
    queryPublicWeeklyStatistics({
      accountId: ACCOUNT_ID,
      databaseId: DATABASE_ID,
      apiToken: 't',
      sql: 'SELECT 1;',
      fetchImpl: async () => new Response(JSON.stringify({ success: false, errors: [{ code: 7403, message: 'denied' }] }), { status: 403 })
    }),
    /7403: denied/
  );
});

test('hasMaterialUsageChange ignores generated_at-only churn and detects real week updates', () => {
  const base = {
    schema_version: 1,
    observation_schema_version: 1,
    generated_at: '2026-12-08T05:00:00.000Z',
    latest_complete_week: '2026-11-30',
    method: 'latest-per-instance-utc-iso-week-rounded-10-min-20-installations',
    weeks: [{ week_start: '2026-11-30', status: 'insufficient_contributors' }]
  };
  assert.equal(hasMaterialUsageChange('', base), true);
  assert.equal(hasMaterialUsageChange(JSON.stringify(base), { ...base, generated_at: '2026-12-11T05:00:00.000Z' }), false);
  assert.equal(
    hasMaterialUsageChange(JSON.stringify(base), {
      ...base,
      latest_complete_week: '2026-12-07',
      weeks: [...base.weeks, { week_start: '2026-12-07', status: 'insufficient_contributors' }]
    }),
    true
  );
});

test('waitForPublishedSnapshot retries HTTP errors and transient fetch rejections until fresh snapshot appears', async () => {
  const expected = { latest_complete_week: '2026-12-07', generated_at: '2026-12-15T05:00:10.000Z' };
  let calls = 0;
  const fakeFetch = async () => {
    calls++;
    if (calls === 1) throw new TypeError('temporary connection reset');
    const payload = calls < 3
      ? { latest_complete_week: '2026-11-30', generated_at: '2026-12-08T05:00:00.000Z' }
      : expected;
    return new Response(JSON.stringify(payload), { status: 200 });
  };
  const sleeps = [];
  const res = await waitForPublishedSnapshot({
    expectedSnapshot: expected,
    maxAttempts: 5,
    intervalMs: 100,
    fetchImpl: fakeFetch,
    sleepImpl: async ms => { sleeps.push(ms); }
  });
  assert.equal(res.attempts, 3);
  assert.deepEqual(sleeps, [100, 100]);

  await assert.rejects(
    waitForPublishedSnapshot({
      expectedSnapshot: expected,
      maxAttempts: 2,
      intervalMs: 10,
      fetchImpl: async () => new Response('stale', { status: 503 }),
      sleepImpl: async () => {}
    }),
    /did not propagate/
  );
});

test('isSnapshotDeployed checks the content-addressed snapshot asset on the public site', async () => {
  const snapshot = { latest_complete_week: '2026-11-30', generated_at: '2026-12-11T15:29:31.007Z' };
  const hash = snapshotAssetHash(snapshot);
  let requestedUrl;
  const deployed = await isSnapshotDeployed({
    snapshot,
    fetchImpl: async (url, init) => {
      requestedUrl = url;
      assert.equal(init.method, 'HEAD');
      return new Response(null, { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  assert.equal(requestedUrl, `https://pipelineframework.org/ecosystem/snapshots/v1-${hash}.json`);
  assert.equal(deployed, true);

  assert.equal(
    await isSnapshotDeployed({ snapshot, fetchImpl: async () => new Response(null, { status: 404 }) }),
    false
  );
  assert.equal(
    await isSnapshotDeployed({ snapshot, fetchImpl: async () => { throw new Error('network'); } }),
    false
  );
});

test('triggerPagesBranchDeployment posts multipart branch form for release-docs', async () => {
  let captured;
  const fakeFetch = async (url, init) => {
    captured = { url, init };
    return new Response(JSON.stringify({ success: true, result: { id: 'dep-123', url: 'https://dep-123.pages.dev' } }), { status: 200 });
  };
  const result = await triggerPagesBranchDeployment({
    accountId: ACCOUNT_ID,
    projectName: 'pipelineframework',
    branch: 'release-docs',
    apiToken: 'pages-token',
    fetchImpl: fakeFetch
  });
  assert.equal(captured.url, `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/pages/projects/pipelineframework/deployments`);
  assert.equal(captured.init.method, 'POST');
  assert.equal(captured.init.body instanceof FormData, true);
  assert.equal(captured.init.body.get('branch'), 'release-docs');
  assert.equal(result.id, 'dep-123');
});

test('queryWeekObservationCount queries parameterized 7-day UTC window', async () => {
  let capturedBody;
  const count = await queryWeekObservationCount({
    accountId: ACCOUNT_ID,
    databaseId: DATABASE_ID,
    apiToken: 'test-token',
    weekStart: '2026-12-14',
    fetchImpl: async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return new Response(JSON.stringify({
        success: true,
        result: [{ success: true, results: [{ count: 0 }] }]
      }), { status: 200 });
    }
  });
  assert.equal(count, 0);
  assert.deepEqual(capturedBody.params, ['2026-12-14', '2026-12-21']);
});

test('resolveWeeklyExport skips empty unmaterialised weeks and fails on non-empty missed weeks', async () => {
  const now = new Date('2026-12-23T11:46:36.000Z');
  const staleQuery = [{
    success: true,
    results: [{
      week_start: '2026-12-07',
      statistics_json: JSON.stringify({ week_start: '2026-12-07', status: 'insufficient_contributors' })
    }]
  }];

  const skipped = await resolveWeeklyExport({
    queryResult: staleQuery,
    now,
    checkObservationCount: async week => {
      assert.equal(week, '2026-12-14');
      return 0;
    }
  });
  assert.deepEqual(skipped, {
    skipped: true,
    reason: 'empty_week',
    latest_complete_week: '2026-12-14'
  });

  await assert.rejects(
    resolveWeeklyExport({
      queryResult: staleQuery,
      now,
      checkObservationCount: async () => 5
    }),
    /Latest closed week has not been materialised/
  );
});
