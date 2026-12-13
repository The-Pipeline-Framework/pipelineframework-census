import { createHash } from 'node:crypto';

const ACCOUNT_ID_RE = /^[a-f0-9]{32}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROJECT_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,128}$/;
const PUBLISHED_SNAPSHOT_URL =
  'https://raw.githubusercontent.com/The-Pipeline-Framework/pipelineframework-census/usage-public/usage.snapshot.json';
const SITE_SNAPSHOT_BASE_URL = 'https://pipelineframework.org/ecosystem/snapshots';

function requireMatch(value, pattern, label) {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function requireToken(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Missing ${label}`);
  }
  return value.trim();
}

function formatCloudflareErrors(body) {
  if (!Array.isArray(body?.errors) || body.errors.length === 0) return 'unknown error';
  return body.errors.map(err => `${err?.code ?? 'err'}: ${err?.message ?? 'unknown'}`).join('; ');
}

export async function queryPublicWeeklyStatistics({ accountId, databaseId, apiToken, sql, fetchImpl = fetch }) {
  const validAccount = requireMatch(accountId, ACCOUNT_ID_RE, 'Cloudflare account ID');
  const validDatabase = requireMatch(databaseId, UUID_RE, 'D1 database ID');
  const token = requireToken(apiToken, 'Cloudflare API token');
  const query = requireToken(sql, 'SQL query');

  const url = `https://api.cloudflare.com/client/v4/accounts/${validAccount}/d1/database/${validDatabase}/query`;
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ sql: query }),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000)
  });

  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error(`Cloudflare D1 query failed with HTTP ${response.status}`);
  }
  if (!response.ok || body?.success !== true || !Array.isArray(body.result)) {
    throw new Error(`Cloudflare D1 query failed (HTTP ${response.status}): ${formatCloudflareErrors(body)}`);
  }
  return body.result;
}

export function hasMaterialUsageChange(previousRaw, nextSnapshot) {
  if (typeof previousRaw !== 'string' || previousRaw.trim().length === 0) return true;
  let previous;
  try {
    previous = JSON.parse(previousRaw);
  } catch {
    return true;
  }
  const comparable = snapshot => ({
    schema_version: snapshot?.schema_version,
    observation_schema_version: snapshot?.observation_schema_version,
    latest_complete_week: snapshot?.latest_complete_week,
    method: snapshot?.method,
    weeks: snapshot?.weeks
  });
  return JSON.stringify(comparable(previous)) !== JSON.stringify(comparable(nextSnapshot));
}

export async function waitForPublishedSnapshot({
  expectedSnapshot,
  url = PUBLISHED_SNAPSHOT_URL,
  maxAttempts = 18,
  intervalMs = 20_000,
  fetchImpl = fetch,
  sleepImpl = ms => new Promise(resolve => setTimeout(resolve, ms))
}) {
  const expectedWeek = expectedSnapshot?.latest_complete_week;
  const expectedGeneratedAt = expectedSnapshot?.generated_at;
  if (typeof expectedWeek !== 'string' || typeof expectedGeneratedAt !== 'string') {
    throw new Error('Expected snapshot must include latest_complete_week and generated_at');
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await fetchImpl(url, {
        redirect: 'error',
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache' },
        signal: AbortSignal.timeout(10_000)
      });
      if (response.ok) {
        const live = await response.json();
        if (live?.latest_complete_week === expectedWeek && live?.generated_at === expectedGeneratedAt) {
          return { attempts: attempt, latest_complete_week: expectedWeek, generated_at: expectedGeneratedAt };
        }
      }
    } catch {
      // Retry transient network, timeout, or JSON parse failures within the attempt budget.
    }
    if (attempt < maxAttempts) await sleepImpl(intervalMs);
  }
  throw new Error(`Published snapshot did not propagate to ${url} within ${maxAttempts} attempts`);
}

export function snapshotAssetHash(snapshot) {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

export async function isSnapshotDeployed({
  snapshot,
  baseUrl = SITE_SNAPSHOT_BASE_URL,
  fetchImpl = fetch
}) {
  const hash = snapshotAssetHash(snapshot);
  const url = `${baseUrl.replace(/\/$/, '')}/v1-${hash}.json`;
  try {
    const response = await fetchImpl(url, {
      method: 'HEAD',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000)
    });
    const contentType = response.headers?.get('content-type') ?? '';
    return response.ok && contentType.toLowerCase().includes('application/json');
  } catch {
    return false;
  }
}

export async function triggerPagesBranchDeployment({
  accountId,
  projectName = 'pipelineframework',
  branch = 'release-docs',
  apiToken,
  fetchImpl = fetch
}) {
  const validAccount = requireMatch(accountId, ACCOUNT_ID_RE, 'Cloudflare account ID');
  const validProject = requireMatch(projectName, PROJECT_RE, 'Cloudflare Pages project name');
  const validBranch = requireMatch(branch, BRANCH_RE, 'Cloudflare Pages branch');
  const token = requireToken(apiToken, 'Cloudflare API token');

  const form = new FormData();
  form.append('branch', validBranch);

  const url = `https://api.cloudflare.com/client/v4/accounts/${validAccount}/pages/projects/${validProject}/deployments`;
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000)
  });

  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error(`Cloudflare Pages deployment trigger failed with HTTP ${response.status}`);
  }
  if (!response.ok || body?.success !== true) {
    throw new Error(`Cloudflare Pages deployment trigger failed (HTTP ${response.status}): ${formatCloudflareErrors(body)}`);
  }
  return {
    id: typeof body.result?.id === 'string' ? body.result.id : '',
    url: typeof body.result?.url === 'string' ? body.result.url : ''
  };
}
