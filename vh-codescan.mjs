#!/usr/bin/env node
// VisionHammer CodeScan for CI pipelines (preview).
// Starts a CodeScan of the commit being built, waits for the result, writes SARIF and a
// markdown summary, and exits with the gate result. Node 20+, no dependencies.
// No source code is sent: the platform reads the repository through the connected integration.

import { appendFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const DEFAULTS = {
  api: 'https://api.visionhammer.io',
  failOn: 'new-critical',
  timeoutMinutes: 15,
  pollSeconds: 10,
  sarif: 'codescan.sarif',
  summary: 'codescan-summary.md',
  audience: 'visionhammer-codescan',
};

export const FAIL_ON = ['never', 'new-critical', 'new-high', 'any-critical'];

export class ConfigError extends Error {}

const FLAGS = {
  '--api': 'api', '--token': 'token', '--fail-on': 'failOn', '--timeout': 'timeoutMinutes',
  '--sarif': 'sarif', '--summary': 'summary', '--repo': 'repo', '--branch': 'branch',
  '--sha': 'sha', '--pr': 'pr', '--base-branch': 'baseBranch', '--poll': 'pollSeconds',
};
const SWITCHES = { '--no-wait': 'noWait', '--fail-on-error': 'failOnError' };

/**
 * VHB-042: the --api value parsed as a URL. https is always accepted; plain http only when the
 * EXACT hostname is localhost or 127.0.0.1 (a prefix match let http://localhost.evil.example
 * through, sending the CI token in clear text to a remote host).
 */
export function isAllowedApiUrl(api) {
  let url;
  try { url = new URL(api); } catch { return false; }
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
}

/** Flags first, then VH_CODESCAN_* env, then defaults. */
export function parseOptions(argv, env) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [name, inline] = a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    if (SWITCHES[name]) { o[SWITCHES[name]] = inline === undefined ? true : inline !== 'false'; continue; }
    if (!FLAGS[name]) throw new ConfigError(`unknown option ${name}`);
    const v = inline !== undefined ? inline : argv[++i];
    if (v === undefined) throw new ConfigError(`${name} needs a value`);
    o[FLAGS[name]] = v;
  }
  const e = (k) => (env[k] === undefined || env[k] === '' ? undefined : env[k]);
  const bool = (v) => v === true || v === 'true' || v === '1';
  const opts = {
    api: (o.api ?? e('VH_CODESCAN_API') ?? DEFAULTS.api).replace(/\/+$/, ''),
    token: o.token ?? e('VH_CODESCAN_TOKEN'),
    failOn: o.failOn ?? e('VH_CODESCAN_FAIL_ON') ?? DEFAULTS.failOn,
    timeoutMinutes: Number(o.timeoutMinutes ?? e('VH_CODESCAN_TIMEOUT') ?? DEFAULTS.timeoutMinutes),
    pollSeconds: Number(o.pollSeconds ?? DEFAULTS.pollSeconds),
    noWait: bool(o.noWait ?? e('VH_CODESCAN_NO_WAIT')),
    failOnError: bool(o.failOnError ?? e('VH_CODESCAN_FAIL_ON_ERROR')),
    sarif: o.sarif ?? e('VH_CODESCAN_SARIF') ?? DEFAULTS.sarif,
    summary: o.summary ?? e('VH_CODESCAN_SUMMARY') ?? DEFAULTS.summary,
    repo: o.repo, branch: o.branch, sha: o.sha, pr: o.pr, baseBranch: o.baseBranch,
  };
  if (!FAIL_ON.includes(opts.failOn)) throw new ConfigError(`--fail-on must be one of ${FAIL_ON.join(', ')}`);
  if (!Number.isFinite(opts.timeoutMinutes) || opts.timeoutMinutes <= 0) throw new ConfigError('--timeout must be a positive number of minutes');
  if (!isAllowedApiUrl(opts.api)) throw new ConfigError('--api must be https');
  return opts;
}

const stripRef = (r) => (r ? r.replace(/^refs\/heads\//, '') : r);

/** The repository, commit, branch and pull request of the CI run, per provider. */
export function detectContext(env, readFile = null) {
  if (env.GITHUB_ACTIONS === 'true') {
    let pr;
    if (env.GITHUB_EVENT_PATH && readFile && (env.GITHUB_EVENT_NAME || '').startsWith('pull_request')) {
      try { pr = JSON.parse(readFile(env.GITHUB_EVENT_PATH))?.pull_request?.number; } catch { pr = undefined; }
    }
    if (!pr && /^refs\/pull\/(\d+)\//.test(env.GITHUB_REF || '')) pr = Number(env.GITHUB_REF.match(/^refs\/pull\/(\d+)\//)[1]);
    let sha = env.GITHUB_SHA;
    if (pr && readFile && env.GITHUB_EVENT_PATH) {
      try { sha = JSON.parse(readFile(env.GITHUB_EVENT_PATH))?.pull_request?.head?.sha || sha; } catch { /* keep */ }
    }
    return {
      provider: 'github', repo: env.GITHUB_REPOSITORY, sha,
      branch: env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME, baseBranch: env.GITHUB_BASE_REF || undefined,
      pr: pr ? Number(pr) : undefined,
      ciRunId: env.GITHUB_RUN_ID ? `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT || 1}` : undefined,
      ciRunUrl: env.GITHUB_SERVER_URL && env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : undefined,
    };
  }
  if (env.TF_BUILD === 'True' || env.TF_BUILD === 'true') {
    const prId = env.SYSTEM_PULLREQUEST_PULLREQUESTNUMBER || env.SYSTEM_PULLREQUEST_PULLREQUESTID;
    return {
      provider: 'azure', repo: env.BUILD_REPOSITORY_NAME, sha: env.BUILD_SOURCEVERSION,
      branch: stripRef(env.SYSTEM_PULLREQUEST_SOURCEBRANCH) || env.BUILD_SOURCEBRANCHNAME,
      baseBranch: stripRef(env.SYSTEM_PULLREQUEST_TARGETBRANCH) || undefined,
      pr: prId ? Number(prId) : undefined, ciRunId: env.BUILD_BUILDID,
      ciRunUrl: env.SYSTEM_COLLECTIONURI && env.SYSTEM_TEAMPROJECT && env.BUILD_BUILDID
        ? `${env.SYSTEM_COLLECTIONURI}${env.SYSTEM_TEAMPROJECT}/_build/results?buildId=${env.BUILD_BUILDID}` : undefined,
    };
  }
  if (env.GITLAB_CI === 'true') {
    return {
      provider: 'gitlab', repo: env.CI_PROJECT_PATH, sha: env.CI_COMMIT_SHA,
      branch: env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME || env.CI_COMMIT_REF_NAME,
      baseBranch: env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME || undefined,
      pr: env.CI_MERGE_REQUEST_IID ? Number(env.CI_MERGE_REQUEST_IID) : undefined,
      ciRunId: env.CI_PIPELINE_ID, ciRunUrl: env.CI_PIPELINE_URL,
    };
  }
  if (env.BITBUCKET_BUILD_NUMBER) {
    return {
      provider: 'bitbucket', repo: env.BITBUCKET_REPO_FULL_NAME, sha: env.BITBUCKET_COMMIT,
      branch: env.BITBUCKET_BRANCH, baseBranch: env.BITBUCKET_PR_DESTINATION_BRANCH || undefined,
      pr: env.BITBUCKET_PR_ID ? Number(env.BITBUCKET_PR_ID) : undefined,
      ciRunId: env.BITBUCKET_BUILD_NUMBER,
      ciRunUrl: env.BITBUCKET_GIT_HTTP_ORIGIN ? `${env.BITBUCKET_GIT_HTTP_ORIGIN}/addon/pipelines/home#!/results/${env.BITBUCKET_BUILD_NUMBER}` : undefined,
    };
  }
  return { provider: 'unknown' };
}

/** The request body; overrides win over the detected context. */
export function buildRequest(ctx, opts) {
  const repo = opts.repo || ctx.repo;
  const sha = opts.sha || ctx.sha;
  const branch = opts.branch || ctx.branch;
  if (!repo || !/^[^/\s]+\/[^\s]+$/.test(repo)) throw new ConfigError('repository unknown: pass --repo owner/name');
  if (!sha || !/^[0-9a-fA-F]{40}$/.test(sha)) throw new ConfigError('commit unknown: pass --sha <40 hex>');
  if (!branch) throw new ConfigError('branch unknown: pass --branch');
  const slash = repo.indexOf('/');
  const body = {
    repoOwner: repo.slice(0, slash), repoName: repo.slice(slash + 1).split('/').pop(),
    branch, commitSha: sha.toLowerCase(), failOn: opts.failOn,
  };
  const pr = opts.pr || ctx.pr;
  if (pr) body.prNumber = Number(pr);
  const base = opts.baseBranch || ctx.baseBranch;
  if (base) body.baseBranch = base;
  if (ctx.ciRunId) body.ciRunId = String(ctx.ciRunId);
  if (ctx.ciRunUrl) body.ciRunUrl = ctx.ciRunUrl;
  return body;
}

/** Exit code of a gate result: only `fail` blocks. */
export function exitCodeFor(gateResult) {
  return gateResult === 'fail' ? 1 : 0;
}

/** A bearer for the API: the CI token, or a GitHub Actions OIDC token. Never logged. */
export async function credential(opts, env, fetchFn) {
  if (opts.token) return opts.token;
  if (env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
    url.searchParams.set('audience', DEFAULTS.audience);
    const r = await fetchFn(url.toString(), { headers: { Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` } });
    if (!r.ok) throw new Error(`could not get a GitHub OIDC token (HTTP ${r.status}); does the job have "permissions: id-token: write"?`);
    const j = await r.json();
    if (!j.value) throw new Error('GitHub returned no OIDC token');
    return j.value;
  }
  throw new ConfigError('no credential: set VH_CODESCAN_TOKEN, or on GitHub Actions grant "permissions: id-token: write"');
}

class ApiError extends Error {
  constructor(status, body) {
    super(`HTTP ${status}${body?.error ? `: ${body.error}` : ''}${body?.message ? ` (${body.message})` : ''}`);
    this.status = status;
    this.body = body;
  }
}

async function call(fetchFn, method, url, bearer, body, as = 'json') {
  const r = await fetchFn(url, {
    method,
    headers: { Authorization: `Bearer ${bearer}`, Accept: as === 'json' ? 'application/json' : '*/*', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  if (!r.ok) {
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* not json */ }
    throw new ApiError(r.status, parsed);
  }
  return as === 'json' ? (text ? JSON.parse(text) : {}) : text;
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

/**
 * The whole run. Returns the exit code. Never throws for platform problems: those warn and exit 0
 * unless failOnError. Configuration problems exit 2.
 */
export async function run({ argv = process.argv.slice(2), env = process.env, fetchFn = globalThis.fetch,
  readFile = null, writeFile = writeFileSync, appendFile = appendFileSync, log = console.log,
  warn = console.error, now = Date.now, wait = sleep } = {}) {
  let opts;
  let body;
  let bearer;
  try {
    opts = parseOptions(argv, env);
    body = buildRequest(detectContext(env, readFile), opts);
  } catch (e) {
    if (e instanceof ConfigError) { warn(`vh-codescan: ${e.message}`); return 2; }
    throw e;
  }
  const platformError = (msg) => {
    warn(`vh-codescan: ${opts.failOnError ? 'error' : 'warning'}: ${msg}`);
    if (env.GITHUB_ACTIONS === 'true') log(`::${opts.failOnError ? 'error' : 'warning'}::VisionHammer CodeScan: ${msg}`);
    return opts.failOnError ? 1 : 0;
  };
  try {
    bearer = await credential(opts, env, fetchFn);
  } catch (e) {
    if (e instanceof ConfigError) { warn(`vh-codescan: ${e.message}`); return 2; }
    return platformError(e.message);
  }
  log(`vh-codescan: scanning ${body.repoOwner}/${body.repoName}@${body.commitSha.slice(0, 12)} (${body.branch}${body.prNumber ? `, PR #${body.prNumber}` : ''}), gate ${opts.failOn}`);
  let started;
  try {
    started = await call(fetchFn, 'POST', `${opts.api}/api/v1/codescan/ci/scans`, bearer, body);
  } catch (e) {
    if (e instanceof ApiError && (e.status === 401 || e.status === 403) && !['CODESCAN_CONTINUOUS_DISABLED', 'CODESCAN_PREMIUM_REQUIRED'].includes(e.body?.error)) {
      warn(`vh-codescan: the credential was refused (${e.message}). Check the CI token or the OIDC trust of this repository.`);
      return 2;
    }
    return platformError(`could not start the scan: ${e.message}`);
  }
  const runId = started.runId;
  setOutput(env, appendFile, 'run-id', runId);
  if (started.reportUrl) log(`vh-codescan: report ${started.reportUrl}`);
  if (opts.noWait) { log(`vh-codescan: started run ${runId} (not waiting)`); return 0; }

  const deadline = now() + opts.timeoutMinutes * 60_000;
  const q = new URLSearchParams({ failOn: opts.failOn });
  if (body.baseBranch) q.set('baseBranch', body.baseBranch);
  let status;
  for (;;) {
    try {
      status = await call(fetchFn, 'GET', `${opts.api}/api/v1/codescan/ci/scans/${encodeURIComponent(runId)}?${q}`, bearer);
    } catch (e) {
      return platformError(`could not read the scan ${runId}: ${e.message}`);
    }
    if (status.finished) break;
    if (now() >= deadline) return platformError(`the scan ${runId} did not finish in ${opts.timeoutMinutes} min`);
    await wait(opts.pollSeconds * 1000);
  }
  const gate = status.gate?.result || 'warn';
  setOutput(env, appendFile, 'gate', gate);
  if (status.status === 'failed') return platformError(`the scan failed on the platform: ${status.error || 'unknown error'}`);

  try {
    const sarif = await call(fetchFn, 'GET', `${opts.api}/api/v1/codescan/ci/scans/${encodeURIComponent(runId)}/sarif?${q}`, bearer, null, 'text');
    writeFile(opts.sarif, sarif);
    setOutput(env, appendFile, 'sarif-file', opts.sarif);
    const md = await call(fetchFn, 'GET', `${opts.api}/api/v1/codescan/ci/scans/${encodeURIComponent(runId)}/summary.md?${q}`, bearer, null, 'text');
    writeFile(opts.summary, md);
    if (env.GITHUB_STEP_SUMMARY) appendFile(env.GITHUB_STEP_SUMMARY, `${md}\n`);
  } catch (e) {
    warn(`vh-codescan: warning: results not written: ${e.message}`);
  }
  const s = status.summary || {};
  log(`vh-codescan: grade ${status.grade?.letter ?? '-'} | new ${s.new ?? 0}, resolved ${s.resolved ?? 0}, persistent ${s.persistent ?? 0}, suppressed ${s.suppressed ?? 0}`);
  for (const reason of status.gate?.reasons || []) log(`vh-codescan:   ${reason}`);
  log(`vh-codescan: gate ${gate.toUpperCase()} (${status.gate?.policy || opts.failOn})`);
  return exitCodeFor(gate);
}

function setOutput(env, appendFile, name, value) {
  if (env.GITHUB_OUTPUT && value !== undefined && value !== null) appendFile(env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

// Action inputs arrive as INPUT_<NAME>; map them to flags.
export function actionArgv(env) {
  const map = { API: '--api', 'FAIL-ON': '--fail-on', TIMEOUT: '--timeout', SARIF: '--sarif', SUMMARY: '--summary',
    REPO: '--repo', BRANCH: '--branch', SHA: '--sha', PR: '--pr', 'BASE-BRANCH': '--base-branch' };
  const argv = [];
  for (const [k, flag] of Object.entries(map)) {
    const v = env[`INPUT_${k}`];
    if (v !== undefined && v !== '') argv.push(flag, v);
  }
  if (env['INPUT_NO-WAIT'] === 'true') argv.push('--no-wait');
  if (env['INPUT_FAIL-ON-ERROR'] === 'true') argv.push('--fail-on-error');
  return argv;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const { readFileSync } = await import('node:fs');
  // The token input goes through the environment, never the command line (process listings).
  if (process.env.INPUT_TOKEN && !process.env.VH_CODESCAN_TOKEN) process.env.VH_CODESCAN_TOKEN = process.env.INPUT_TOKEN;
  const argv = process.env.GITHUB_ACTION && Object.keys(process.env).some((k) => k.startsWith('INPUT_'))
    ? [...actionArgv(process.env), ...process.argv.slice(2)] : process.argv.slice(2);
  run({ argv, readFile: (p) => readFileSync(p, 'utf8') })
    .then((code) => process.exit(code))
    .catch((e) => { console.error(`vh-codescan: unexpected error: ${e.message}`); process.exit(2); });
}
