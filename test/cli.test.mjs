import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseOptions, detectContext, buildRequest, exitCodeFor, credential, run, actionArgv, ConfigError, isAllowedApiUrl,
} from '../vh-codescan.mjs';

const SHA = '0123456789abcdef0123456789abcdef01234567';

test('context: GitHub push and pull request', () => {
  const push = detectContext({ GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'acme/shop', GITHUB_SHA: SHA,
    GITHUB_REF_NAME: 'main', GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '2', GITHUB_SERVER_URL: 'https://github.com' });
  assert.equal(push.provider, 'github');
  assert.equal(push.branch, 'main');
  assert.equal(push.ciRunId, '42-2');
  assert.equal(push.ciRunUrl, 'https://github.com/acme/shop/actions/runs/42');
  const event = JSON.stringify({ pull_request: { number: 7, head: { sha: 'f'.repeat(40) } } });
  const pr = detectContext({ GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'acme/shop', GITHUB_SHA: SHA,
    GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: '/e.json', GITHUB_HEAD_REF: 'feat/x', GITHUB_BASE_REF: 'main',
    GITHUB_REF: 'refs/pull/7/merge' }, () => event);
  assert.equal(pr.pr, 7);
  assert.equal(pr.branch, 'feat/x');
  assert.equal(pr.baseBranch, 'main');
  assert.equal(pr.sha, 'f'.repeat(40), 'a PR scans its head commit, not the merge commit');
});

test('context: Azure Pipelines, GitLab and Bitbucket', () => {
  const az = detectContext({ TF_BUILD: 'True', BUILD_REPOSITORY_NAME: 'acme/shop', BUILD_SOURCEVERSION: SHA,
    BUILD_SOURCEBRANCHNAME: 'main', SYSTEM_PULLREQUEST_PULLREQUESTID: '12',
    SYSTEM_PULLREQUEST_SOURCEBRANCH: 'refs/heads/feat/y', SYSTEM_PULLREQUEST_TARGETBRANCH: 'refs/heads/main', BUILD_BUILDID: '9' });
  assert.deepEqual([az.provider, az.branch, az.baseBranch, az.pr], ['azure', 'feat/y', 'main', 12]);
  const gl = detectContext({ GITLAB_CI: 'true', CI_PROJECT_PATH: 'acme/shop', CI_COMMIT_SHA: SHA, CI_COMMIT_REF_NAME: 'main',
    CI_MERGE_REQUEST_IID: '3', CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: 'feat/z', CI_MERGE_REQUEST_TARGET_BRANCH_NAME: 'main',
    CI_PIPELINE_ID: '100', CI_PIPELINE_URL: 'https://gitlab.example/p/100' });
  assert.deepEqual([gl.provider, gl.branch, gl.baseBranch, gl.pr, gl.ciRunUrl], ['gitlab', 'feat/z', 'main', 3, 'https://gitlab.example/p/100']);
  const bb = detectContext({ BITBUCKET_BUILD_NUMBER: '5', BITBUCKET_REPO_FULL_NAME: 'acme/shop', BITBUCKET_COMMIT: SHA,
    BITBUCKET_BRANCH: 'feat/w', BITBUCKET_PR_ID: '4', BITBUCKET_PR_DESTINATION_BRANCH: 'main' });
  assert.deepEqual([bb.provider, bb.branch, bb.baseBranch, bb.pr], ['bitbucket', 'feat/w', 'main', 4]);
  assert.equal(detectContext({}).provider, 'unknown');
});

test('options: flags beat env beat defaults; bad values are config errors', () => {
  const o = parseOptions(['--fail-on', 'new-high', '--timeout=5', '--no-wait'], { VH_CODESCAN_FAIL_ON: 'never', VH_CODESCAN_TOKEN: 't' });
  assert.equal(o.failOn, 'new-high');
  assert.equal(o.timeoutMinutes, 5);
  assert.equal(o.noWait, true);
  assert.equal(o.token, 't');
  assert.equal(o.api, 'https://api.visionhammer.io');
  assert.equal(parseOptions([], { VH_CODESCAN_FAIL_ON: 'never' }).failOn, 'never');
  assert.throws(() => parseOptions(['--fail-on', 'sometimes'], {}), ConfigError);
  assert.throws(() => parseOptions(['--bogus'], {}), ConfigError);
  assert.throws(() => parseOptions(['--api', 'http://evil.example'], {}), ConfigError);
});

test('options: --api http only for the exact local hostname (VHB-042)', () => {
  for (const ok of ['https://api.visionhammer.io', 'https://x.example:8443/base', 'http://localhost', 'http://localhost:8080',
    'http://127.0.0.1:9000/api']) {
    assert.equal(isAllowedApiUrl(ok), true, ok);
    assert.equal(parseOptions(['--api', ok], {}).api, ok.replace(/\/+$/, ''));
  }
  for (const bad of ['http://localhost.evil.example', 'http://127.0.0.1.evil.example', 'http://localhost@evil.example',
    'http://localhostevil.example:80', 'http://evil.example/localhost', 'ftp://localhost', 'localhost:8080', 'not a url', '']) {
    assert.equal(isAllowedApiUrl(bad), false, bad);
  }
  assert.throws(() => parseOptions(['--api', 'http://localhost.evil.example'], {}), ConfigError);
  assert.throws(() => parseOptions([], { VH_CODESCAN_API: 'http://localhost@evil.example' }), ConfigError);
});

test('request: overrides win and the body is well formed', () => {
  const body = buildRequest({ repo: 'acme/shop', sha: SHA.toUpperCase(), branch: 'main', pr: 7, baseBranch: 'dev', ciRunId: '1' },
    parseOptions(['--branch', 'feat/q'], {}));
  assert.deepEqual(body, { repoOwner: 'acme', repoName: 'shop', branch: 'feat/q', commitSha: SHA, failOn: 'new-critical',
    prNumber: 7, baseBranch: 'dev', ciRunId: '1' });
  assert.throws(() => buildRequest({ repo: 'acme/shop', sha: 'abc', branch: 'main' }, parseOptions([], {})), ConfigError);
  assert.throws(() => buildRequest({}, parseOptions([], {})), ConfigError);
});

test('gate: only fail blocks', () => {
  assert.equal(exitCodeFor('fail'), 1);
  for (const g of ['pass', 'warn', 'pending', undefined]) assert.equal(exitCodeFor(g), 0);
});

test('credential: GitHub OIDC with the VisionHammer audience, token wins', async () => {
  let asked;
  const fetchFn = async (url, init) => { asked = { url, auth: init.headers.Authorization }; return { ok: true, json: async () => ({ value: 'oidc.jwt' }) }; };
  const env = { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://gh.example/token?x=1', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req' };
  assert.equal(await credential({}, env, fetchFn), 'oidc.jwt');
  assert.match(asked.url, /audience=visionhammer-codescan/);
  assert.equal(asked.auth, 'Bearer req');
  assert.equal(await credential({ token: 'vhci_x' }, env, fetchFn), 'vhci_x');
  await assert.rejects(credential({}, {}, fetchFn), ConfigError);
});

test('action inputs map to flags and never carry the token', () => {
  const argv = actionArgv({ 'INPUT_FAIL-ON': 'new-high', INPUT_TIMEOUT: '3', 'INPUT_NO-WAIT': 'false', INPUT_TOKEN: 'secret' });
  assert.deepEqual(argv, ['--fail-on', 'new-high', '--timeout', '3']);
});

// ---- end to end with a mocked API -----------------------------------------------------------

function harness(statuses, { startStatus = 202, startBody = { runId: 'r1', reportUrl: 'https://app/r1' }, gate = 'fail' } = {}) {
  const files = {};
  const logs = [];
  const calls = [];
  let i = 0;
  const fetchFn = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', auth: init.headers?.Authorization });
    const resp = (status, body) => ({ ok: status < 400, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)), json: async () => body });
    if (url.endsWith('/api/v1/codescan/ci/scans')) return resp(startStatus, startBody);
    if (url.includes('/sarif')) return resp(200, '{"version":"2.1.0","runs":[]}');
    if (url.includes('/summary.md')) return resp(200, '# CodeScan: FAIL');
    const s = statuses[Math.min(i++, statuses.length - 1)];
    return typeof s === 'number' ? resp(s, { error: 'boom' }) : resp(200, s);
  };
  const env = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'acme/shop', GITHUB_SHA: SHA, GITHUB_REF_NAME: 'main',
    VH_CODESCAN_TOKEN: 'vhci_secret', GITHUB_OUTPUT: '/out', GITHUB_STEP_SUMMARY: '/summary' };
  let clock = 0;
  const deps = {
    env, fetchFn, readFile: () => '{}',
    writeFile: (p, c) => { files[p] = c; },
    appendFile: (p, c) => { files[p] = (files[p] || '') + c; },
    log: (m) => logs.push(m), warn: (m) => logs.push(m),
    now: () => clock, wait: async (ms) => { clock += ms; },
  };
  return { deps, files, logs, calls };
}

const done = (gate) => ({ finished: true, status: 'completed', grade: { letter: 'C', score: 70 },
  summary: { new: 1, resolved: 0, persistent: 3, suppressed: 0 }, gate: { policy: 'new-critical', result: gate, reasons: ['1 new CRITICAL: SQL injection (api)'] } });

test('run: polls until finished, writes SARIF and summary, fails the build on a failed gate', async () => {
  const h = harness([{ finished: false, status: 'running' }, { finished: false, status: 'running' }, done('fail')]);
  const code = await run({ argv: [], ...h.deps });
  assert.equal(code, 1);
  assert.equal(h.files['codescan.sarif'], '{"version":"2.1.0","runs":[]}');
  assert.equal(h.files['codescan-summary.md'], '# CodeScan: FAIL');
  assert.match(h.files['/summary'], /CodeScan: FAIL/);
  assert.match(h.files['/out'], /run-id=r1/);
  assert.match(h.files['/out'], /gate=fail/);
  assert.equal(h.calls.filter((c) => c.url.includes('/scans/r1?')).length, 3);
  assert.ok(h.calls.every((c) => c.auth === 'Bearer vhci_secret'));
  assert.ok(!h.logs.join('\n').includes('vhci_secret'), 'the token is never printed');
});

test('run: a passing or warning gate exits 0', async () => {
  for (const g of ['pass', 'warn']) {
    const h = harness([done(g)]);
    assert.equal(await run({ argv: [], ...h.deps }), 0);
  }
});

test('run: timeout and platform errors warn and exit 0, or 1 with --fail-on-error', async () => {
  const slow = harness([{ finished: false, status: 'running' }]);
  assert.equal(await run({ argv: ['--timeout', '1'], ...slow.deps }), 0);
  assert.match(slow.logs.join('\n'), /did not finish/);
  const down = harness([], { startStatus: 503, startBody: { error: 'unavailable' } });
  assert.equal(await run({ argv: [], ...down.deps }), 0);
  const strict = harness([], { startStatus: 503, startBody: { error: 'unavailable' } });
  assert.equal(await run({ argv: ['--fail-on-error'], ...strict.deps }), 1);
  const failed = harness([{ finished: true, status: 'failed', error: 'source unavailable', gate: { result: 'warn' } }]);
  assert.equal(await run({ argv: [], ...failed.deps }), 0);
});

test('run: a refused credential is a configuration error (exit 2); a disabled feature only warns', async () => {
  const refused = harness([], { startStatus: 401, startBody: { error: 'unauthorized' } });
  assert.equal(await run({ argv: [], ...refused.deps }), 2);
  const disabled = harness([], { startStatus: 403, startBody: { error: 'CODESCAN_CONTINUOUS_DISABLED' } });
  assert.equal(await run({ argv: [], ...disabled.deps }), 0);
});

test('run: --no-wait returns after starting', async () => {
  const h = harness([]);
  assert.equal(await run({ argv: ['--no-wait'], ...h.deps }), 0);
  assert.equal(h.calls.length, 1);
});

test('run: missing context is a configuration error', async () => {
  const h = harness([]);
  h.deps.env = { VH_CODESCAN_TOKEN: 't' };
  assert.equal(await run({ argv: [], ...h.deps }), 2);
});
