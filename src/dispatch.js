const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOW_RE = /^[A-Za-z0-9._-]+\.ya?ml$/;
const REF_RE = /^[A-Za-z0-9._/-]{1,128}$/;

function requireMatch(value, pattern, label) {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

/** Dispatches the snapshot publication workflow on GitHub Actions after a newly materialised week. */
export async function triggerSnapshotWorkflow({
  token,
  repo = 'The-Pipeline-Framework/pipelineframework-census',
  workflow = 'publish-usage-snapshot.yml',
  ref = 'main',
  fetchImpl = fetch
}) {
  if (typeof token !== 'string' || token.trim().length === 0) {
    return { triggered: false, reason: 'unconfigured' };
  }
  const validRepo = requireMatch(repo, REPO_RE, 'GitHub repository');
  const validWorkflow = requireMatch(workflow, WORKFLOW_RE, 'GitHub workflow file');
  const validRef = requireMatch(ref, REF_RE, 'GitHub ref');

  const url = `https://api.github.com/repos/${validRepo}/actions/workflows/${validWorkflow}/dispatches`;
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token.trim()}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'pipelineframework-census-worker',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ ref: validRef }),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000)
  });

  if (!response.ok) {
    throw new Error(`GitHub workflow dispatch failed with HTTP ${response.status}`);
  }
  return { triggered: true, status: response.status };
}
