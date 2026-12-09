# Release Process

## Status

Releases are cut from the private repository
`yacketrj/Arrakis-Control-Panel`. The upstream
`Red-Blink/dune-awakening-selfhost-docker` repository remains the source of
truth for WebUI adapter behavior, but this project does not publish upstream
changes or upstream pull requests unless explicitly requested.

## Release Standard

- Use Semantic Versioning tags in the form `vMAJOR.MINOR.PATCH`.
- Use release candidate tags in the form `vMAJOR.MINOR.PATCH-rc.N` (and `-beta.N` for a feature-complete
  build that is only on a test target). The stage is dotted. An `-alpha.N` is never published.
- Use `RMAJOR.MINOR.PATCH` only as a human release-train label in planning
  documents. The corresponding repository tag remains `vMAJOR.MINOR.PATCH`.
- Cut releases only from `main` after the release-preparation pull request has
  merged.
- Use annotated Git tags for release tags.
- Keep release evidence under `docs/releases/vMAJOR.MINOR.PATCH.md` (one file for the version, whichever
  candidate is under test). The release notes themselves are the `## [X.Y.Z] - date` section of `CHANGELOG.md`.
- Keep `CHANGELOG.md`, `package.json`, `package-lock.json`, and
  `addon/addon.json` aligned.
- Attach checksummed release artifacts and the CycloneDX SBOM to the GitHub
  Release.

Pre-1.0 versions may change operator-facing behavior, but every release still
requires the same security gates and documentation evidence.

The current planning baseline is `R0.9.0` release candidate freeze for
`v1.0.0-rc.1`. The current release candidate is `v1.0.0-rc.2` (see
`package.json`, `addon/addon.json`, and `CHANGELOG.md`); no stable `v1.0.0`
has shipped yet. Before promoting a stable release, open a
release-preparation pull request that intentionally promotes a verified
candidate.

An earlier numbering line reached `v1.5.0` in `package.json` before the
project was renamed to Arrakis Control Panel; that line was never tagged or
released, and versioning restarted from `v1.0.0-rc.1` after the rename. Treat
any reference to `v1.1.0`&ndash;`v1.5.0` as historical planning artifacts, not
the current release state.

## Production Release Train

The read-only production target is `R1.0.0`, published as tag `v1.0.0`.
Production readiness is tracked in `docs/production-release-plan.md`.

Release train rules:

- `R0.x.y` releases are pre-production hardening, compatibility, and release
  evidence releases.
- `R1.0.0-rc.N` candidates must be published as GitHub prereleases before
  stable `R1.0.0`.
- `R1.0.0` must remain read-only unless the repository owner explicitly
  re-scopes the release after upstream publishes a write-capable adapter
  contract.
- Write-capable command families are breaking risk-profile changes and should
  use a later major release train unless they are disabled-by-default
  foundation work with no write execution path.

## Release Candidates

Release candidates are GitHub prereleases. Use them when a change should receive
full release-artifact validation before becoming the latest stable operator
release.

Release candidate rules:

- Use `rc.1`, `rc.2`, and later suffixes on the target stable version.
- The manifests hold the target version only: from the release-preparation PR on, `package.json`,
  `package-lock.json` and `addon/addon.json` say `X.Y.Z`, never `X.Y.Z-rc.N`. The stage is only in the tag, so the
  final `vX.Y.Z` is the SAME COMMIT as the last accepted `-rc.N` (a fix is a new commit and the next `-rc.N`).
- Keep `package.json`, `package-lock.json`, `addon/addon.json`,
  `CHANGELOG.md`, and `docs/releases/vMAJOR.MINOR.PATCH.md` aligned (older candidates have a file of their own,
  `docs/releases/vMAJOR.MINOR.PATCH-rc.N.md`; those stay as history).
- Publish RC tags only after the release-candidate preparation PR merges to
  `main`.
- The release workflow creates a candidate as a pre-release that is not Latest; only a final release is Latest.
- A final is promoted from the last accepted `-rc.N`, never cut from a beta: the accepted commit gets its `-rc.N`
  (a run on the test target) and the final tag is made on that same commit. The workflow attaches the candidate's
  assets to the final unchanged, after checking them against their recorded checksums; it never publishes a rebuild.
- Promote to a stable release only after local gates, GitHub CI/security gates,
  artifact checksum verification, and any planned operator smoke testing pass.
- Do not promote if any medium, high, or critical security finding is
  unresolved.

Upstream release-candidate tags are compatibility signals, not stable baselines.
Track them in roadmap or adapter-contract evidence when useful, but keep the
default compatibility baseline on the latest upstream stable release unless the
repository owner explicitly approves targeting an upstream RC.

## Tags and the release workflow

Pushing a tag `vX.Y.Z[-beta.N|-rc.N]` runs `.github/workflows/release-artifacts.yml`, which creates the GitHub
release: **tagging is publishing**, so tag only when the candidate is ready. Tags are annotated, made on a commit
that is on `main`, and never moved, renamed or deleted (a documented emergency repair approved by the operator is the
one exception); a mistake is answered by a new tag.

On the merged release-preparation commit, before any tag exists:

```
git fetch origin --tags
node scripts/release-check.js check --tag vX.Y.Z-rc.N --ref <FULL_SHA> --pre-tag
node scripts/release-check.js notes --tag vX.Y.Z-rc.N --ref <FULL_SHA>
gh api "repos/<OWNER>/<REPO>/commits/<FULL_SHA>/check-runs?per_page=100" --paginate > runs.json
node scripts/release-check.js checks --json runs.json --require test
```

The pre-tag check runs the same checks as the workflow does after the tag exists (the manifests and the dated
CHANGELOG section match the tag's X.Y.Z, the commit is on `main`, the name is not taken, a final needs an existing
annotated `-rc.N` tag on the same commit) and the last command is the check-run gate; a failure after the tag exists
would burn the version. `bash scripts/cut-release.sh vX.Y.Z-rc.N` runs these and the local gates, then makes and
pushes the tag (maintainer only). If a step of the workflow fails, fix the cause and run the workflow again from the
Actions tab with the tag as input: it resumes the same draft release and never moves the tag; a release that is
already published is left alone.

Production installs a **final tag only**; a test target also takes a candidate tag. A fresh install or an update takes
the tag (`--tag`) and writes down the tag, the full commit id and the previous tag for rollback.

## Required Preconditions

Before a release branch or tag:

1. Refresh the standalone upstream reference clone.
2. Record the upstream commit SHA and latest tag used for compatibility review.
3. Fetch and fast-forward the bot repository `main`.
4. Confirm the bot repository remote is
   `git@github.com:yacketrj/Arrakis-Control-Panel.git`.
5. Confirm the worktree is clean before creating the release branch.
6. Open a focused release-preparation pull request.

## Release Preparation Pull Request

The release-preparation PR must include:

- version updates, if any
- `CHANGELOG.md` updates
- `docs/releases/vMAJOR.MINOR.PATCH.md`
- a durable `docs/changes/PR-####-*.md` note
- updated operator or security docs when behavior, support, or evidence changed
- unit tests for release tooling changes

The PR body and change note must use the transparency sections from
`docs/pr-transparency-template.md`.

## Automated Release Gates

`npm run check` includes:

- unit tests
- release metadata validation
- zero-permission addon packaging
- CycloneDX SBOM generation

The GitHub release workflow also:

- rejects tag pushes where `GITHUB_REF_NAME` does not match `package.json`
  version
- verifies addon and SBOM SHA-256 checksum files
- uploads workflow artifacts for manual review
- creates the GitHub Release only for validated tag pushes

The workflow uses `contents: write` only so it can create the GitHub Release and
upload assets. This permission is limited to the release workflow; pull-request
security gates do not need release write permission.

## Security Gates

Release candidates must pass the same security gates as ordinary pull requests:

- `npm run check`
- `npm audit --audit-level=moderate`
- Semgrep
- Gitleaks history and worktree scans
- Trivy filesystem scan
- dependency review when dependencies change
- Docker image build
- Trivy image scan

Do not release with unresolved medium, high, or critical security findings. Fix
the finding before release, or open a GitHub issue with severity, affected
component, evidence, planned resolution, and owner. Use private reporting or a
private issue when evidence includes secrets, exploit detail, private deployment
details, or user-identifying data.

## Tagging

After the release-preparation PR merges and `main` is clean:

```bash
git switch main
git pull --ff-only
npm run check
git tag -a v0.1.0 -m "Release v0.1.0"
git push origin v0.1.0
```

Replace `v0.1.0` with the target version, such as `v0.1.1-rc.1` for a release
candidate or `v0.1.1` for a stable patch release. The tag push starts the
release workflow. Do not move or replace release tags except for a documented
emergency repair approved by the repository owner.

## Release Artifacts

Each release should publish:

- `discord-readonly-bot-vMAJOR.MINOR.PATCH.tar.gz`
- `discord-readonly-bot-vMAJOR.MINOR.PATCH.tar.gz.sha256`
- `arrakis-control-panel.cdx.json`
- `arrakis-control-panel.cdx.json.sha256`

The addon package must remain zero-permission. The SBOM must be generated from
the committed `package-lock.json`.

After a tag publishes, record post-publication evidence under
`docs/release-evidence/vMAJOR.MINOR.PATCH*.md`. The evidence should include the
tag, target commit, release workflow run, GitHub Release URL, prerelease or
stable state, asset names, and downloaded-asset checksum verification.

## Privacy and PII

Release notes, PR bodies, issues, screenshots, logs, and artifacts must not
include unredacted emails, SteamIDs, FuncomIDs, real names, keys, passwords,
tokens, cookies, authorization headers, private server addresses, or `.env`
contents. PCI/payment-card data is not expected in this project; if it appears,
treat it as a security finding and stop the data flow before expanding release
scope.

## Rollback and Revocation

If a release is unsafe:

1. Mark the GitHub Release as a pre-release or remove the release assets if
   distribution must stop immediately.
2. Open a GitHub issue or private advisory with evidence and owner.
3. Revoke exposed credentials if secrets were involved.
4. Patch on a new PR and release a higher version.
5. Do not rewrite public release history unless the repository owner approves an
   emergency correction.

## SOC 2 Alignment

This repository is not SOC 2 certified by itself. Release evidence supports a
SOC 2-aligned change-management record by preserving:

- pull request review trail
- change note
- release notes
- security gate output
- SBOM and checksums
- finding disposition or tracking issue
- upstream compatibility evidence

## Sources

- Semantic Versioning: https://semver.org/
- GitHub Releases documentation:
  https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases
- GitHub Actions permissions:
  https://docs.github.com/en/actions/security-guides/automatic-token-authentication
- CycloneDX JSON format: https://cyclonedx.org/docs/1.6/json/
