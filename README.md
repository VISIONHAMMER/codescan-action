# VisionHammer CodeScan for CI pipelines (preview)

Runs a [VisionHammer](https://visionhammer.io) CodeScan of the commit being built, waits for the result, writes a
SARIF file and a markdown summary, and **gates the merge** on new findings.

> **Preview.** The API this step calls is being rolled out. There is no `v1` tag yet: pin a commit SHA if you try it.

- Works on **GitHub Actions**, **Azure Pipelines**, **GitLab CI** and **Bitbucket Pipelines** (Node 20+, no dependencies).
- **No source code leaves your pipeline.** The step sends the repository name, branch, commit SHA, pull request number
  and the CI run URL. VisionHammer reads the repository through the integration you connected in the platform.
- Compares the commit with the last scan of its base branch (pull requests) or of its own branch (pushes), so the gate
  only looks at what **this change introduces**. Findings you triaged as *not exploitable* or *accepted risk* never block.

## GitHub Actions

With OIDC there is no secret to store. Allow the repository once in VisionHammer
(CodeScan → CI access → GitHub OIDC) and give the job `id-token: write`:

```yaml
name: CodeScan
on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read
  id-token: write          # OIDC token for VisionHammer
  security-events: write   # only for the optional SARIF upload below

jobs:
  codescan:
    runs-on: ubuntu-latest
    steps:
      - uses: VISIONHAMMER/codescan-action@<commit-sha>
        id: codescan
        with:
          fail-on: new-critical
      # Optional: show the findings in GitHub code scanning
      - uses: github/codeql-action/upload-sarif@v3
        if: always() && steps.codescan.outputs.sarif-file != ''
        with:
          sarif_file: ${{ steps.codescan.outputs.sarif-file }}
          category: visionhammer-codescan
```

With a CI token instead of OIDC, add `token: ${{ secrets.VH_CODESCAN_TOKEN }}`.

## Azure Pipelines

Create a CI token in VisionHammer and store it as the secret variable `VH_CODESCAN_TOKEN`.

```yaml
steps:
  - checkout: none
  - script: |
      curl -fsSL -o vh-codescan.mjs https://raw.githubusercontent.com/VISIONHAMMER/codescan-action/<commit-sha>/vh-codescan.mjs
      node vh-codescan.mjs --fail-on new-critical
    displayName: VisionHammer CodeScan
    env:
      VH_CODESCAN_TOKEN: $(VH_CODESCAN_TOKEN)
  - publish: codescan.sarif
    artifact: CodeAnalysisLogs
    condition: always()
```

## GitLab CI

Store the token as the masked CI/CD variable `VH_CODESCAN_TOKEN`.

```yaml
codescan:
  image: node:20-alpine
  script:
    - wget -qO vh-codescan.mjs https://raw.githubusercontent.com/VISIONHAMMER/codescan-action/<commit-sha>/vh-codescan.mjs
    - node vh-codescan.mjs --fail-on new-critical
  artifacts:
    when: always
    paths: [codescan.sarif, codescan-summary.md]
```

## Bitbucket Pipelines

Store the token as the secured repository variable `VH_CODESCAN_TOKEN`.

```yaml
pipelines:
  default:
    - step:
        name: VisionHammer CodeScan
        image: node:20-alpine
        script:
          - wget -qO vh-codescan.mjs https://raw.githubusercontent.com/VISIONHAMMER/codescan-action/<commit-sha>/vh-codescan.mjs
          - node vh-codescan.mjs --fail-on new-critical
        artifacts:
          - codescan.sarif
          - codescan-summary.md
```

## Inputs and flags

| Action input | CLI flag / env | Default | Meaning |
|---|---|---|---|
| `token` | `--token` / `VH_CODESCAN_TOKEN` | (OIDC on GitHub) | CI token `vhci_...` |
| `fail-on` | `--fail-on` / `VH_CODESCAN_FAIL_ON` | `new-critical` | gate policy, see below |
| `timeout` | `--timeout` / `VH_CODESCAN_TIMEOUT` | `15` | minutes to wait |
| `no-wait` | `--no-wait` | `false` | start the scan and exit 0 |
| `fail-on-error` | `--fail-on-error` | `false` | fail when the platform cannot scan |
| `sarif` | `--sarif` | `codescan.sarif` | SARIF output path |
| `summary` | `--summary` | `codescan-summary.md` | markdown output path |
| `api` | `--api` / `VH_CODESCAN_API` | `https://api.visionhammer.io` | API base URL |
| `repo`, `branch`, `sha`, `pr`, `base-branch` | same flags | detected | override the detected context |

Outputs (GitHub): `run-id`, `gate` (`pass`, `warn`, `fail`), `sarif-file`.

## Gate policies

| Policy | Blocks when |
|---|---|
| `never` | never; only reports |
| `new-critical` (default) | the change introduces a CRITICAL finding |
| `new-high` | the change introduces a CRITICAL or HIGH finding |
| `any-critical` | the commit has any CRITICAL finding, new or not |

A scan where a security engine could not run reports `warn`, never a clean `pass`.

## Exit codes

| Code | When |
|---|---|
| `0` | gate `pass` or `warn`; also when the platform cannot scan or the wait times out (a warning is printed) |
| `1` | gate `fail`; or a platform problem with `--fail-on-error` |
| `2` | configuration problem: unknown repository/commit/branch, no credential, credential refused |

## Development

```sh
node --test
```

Copyright VisionHammer. All rights reserved.
