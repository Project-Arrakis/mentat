#!/usr/bin/env node
// The release checks of the organization's release requirement (Requirement 34), for this repository. Standard library only; it reads git and files and changes nothing.
//
//   node scripts/release-check.js check --tag vX.Y.Z[-stage.N] [--ref REF] [--pre-tag] [--default-branch origin/main]
//   node scripts/release-check.js notes --tag vX.Y.Z[-stage.N] [--ref REF]
//   node scripts/release-check.js checks --json FILE [--ignore NAME ...] [--require NAME ...]
//   node scripts/release-check.js rc-for --tag vX.Y.Z [--ref REF]
//
// `check` is the tag check (run in the release workflow, with the tag) and the pre-tag check (run by the maintainer on the commit before
// the tag exists: `--pre-tag`). The manifest holds the target version and never the stage, so the tag's vX.Y.Z is compared with
// package.json, addon/addon.json and package-lock.json (both of its version fields) at the commit, and with the `## [X.Y.Z] - date` section of
// CHANGELOG.md at the commit. The commit must be on the default branch. With a tag that exists (no --pre-tag) the tag must be an annotated
// tag that points at that commit. A FINAL tag must point at the same commit as an existing -rc.N tag of the same X.Y.Z (final = the
// commit of the accepted candidate; it never rebuilds).
// `notes` prints the release notes: the changelog section, with a first line that says which candidate it is.
// `checks` reads the check runs of a commit (the output of `gh api repos/OWNER/REPO/commits/SHA/check-runs --paginate`) and fails unless every
// run, apart from the ignored names, finished and succeeded (skipped and neutral are fine) and every required name is there.
// `rc-for` prints the newest -rc.N tag of the same X.Y.Z that points at the commit (exit 1 when there is none).
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)\.([1-9]\d*))?$/;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const OK_CONCLUSIONS = new Set(['success', 'skipped', 'neutral']);
const STAGE_NAMES = { alpha: 'Alpha', beta: 'Beta', rc: 'Release candidate' };

// {core, stage, number} for a tag like v0.1.0-rc.2; stage and number are null for a final. null when the shape is wrong.
export function parseTag(tag) {
  const m = TAG.exec(tag || '');
  if (!m) return null;
  return { core: `${m[1]}.${m[2]}.${m[3]}`, stage: m[4] || null, number: m[5] ? Number(m[5]) : null };
}

export function git(repo, ...args) {
  const done = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  return { code: done.status === null ? 1 : done.status, out: (done.stdout || '').trim(), err: (done.stderr || '').trim() };
}

export function commitOf(repo, ref) {
  const r = git(repo, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
  return r.code === 0 ? r.out : null;
}

// The lines under `## [core] - date`, up to the next `## ` heading, or null when there is no such dated section.
export function changelogSection(text, core) {
  const lines = text.split(/\r?\n/);
  const prefix = `## [${core}] - `;
  const start = lines.findIndex((l) => l.startsWith(prefix) && /^\d{4}-\d{2}-\d{2}\s*$/.test(l.slice(prefix.length)));
  if (start < 0) return null;
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('## ')) break;
    body.push(line);
  }
  return body.join('\n').replace(/^\n+|\n+$/g, '');
}

// {tag: commit} for every vCORE-rc.N tag
export function rcTags(repo, core) {
  const found = {};
  for (const name of git(repo, 'tag', '--list', `v${core}-rc.*`).out.split('\n').filter(Boolean)) {
    const p = parseTag(name);
    if (p && p.core === core && p.stage === 'rc' && git(repo, 'cat-file', '-t', `refs/tags/${name}`).out === 'tag') {
      const sha = commitOf(repo, `refs/tags/${name}`);
      if (sha) found[name] = sha;
    }
  }
  return found;
}

function jsonAt(repo, sha, path) {
  const r = git(repo, 'show', `${sha}:${path}`);
  if (r.code !== 0) return { missing: true };
  try { return { value: JSON.parse(r.out) }; } catch { return { bad: true }; }
}

// A list of problems; empty when the tag (or, with preTag, the commit) may be released.
export function check(repo, tag, ref, preTag, defaultBranch) {
  const problems = [];
  const parsed = parseTag(tag);
  if (!parsed) return [`the tag '${tag}' is not vX.Y.Z or vX.Y.Z-alpha|beta|rc.N`];
  const { core, stage } = parsed;
  const sha = preTag ? commitOf(repo, ref || 'HEAD') : commitOf(repo, `refs/tags/${tag}`);
  if (!sha) return [`cannot resolve ${preTag ? (ref || 'HEAD') : `refs/tags/${tag}`}`];
  if (preTag) {
    // a tag is never moved: if the name is taken, locally or on the remote (after git fetch --tags), the version is gone
    if (git(repo, 'rev-parse', '--verify', '--quiet', `refs/tags/${tag}`).code === 0) problems.push(`the tag ${tag} already exists: a tag is never moved, use the next number`);
  } else {
    const kind = git(repo, 'cat-file', '-t', `refs/tags/${tag}`);
    if (kind.code !== 0) problems.push(`the tag ${tag} does not exist`);
    else if (kind.out !== 'tag') problems.push(`the tag ${tag} is not an annotated tag (git tag -a)`);
    if (ref) {
      const want = commitOf(repo, ref);
      if (want && want !== sha) problems.push(`the tag ${tag} points at ${sha}, not at ${want}`);
    }
  }
  const pkg = jsonAt(repo, sha, 'package.json');
  if (pkg.missing || pkg.bad || typeof pkg.value?.version !== 'string') problems.push('package.json at the commit has no readable version');
  else if (!VERSION.test(pkg.value.version)) problems.push(`package.json holds '${pkg.value.version}': it must be exactly X.Y.Z, never a stage`);
  else if (pkg.value.version !== core) problems.push(`package.json is ${pkg.value.version} but the tag is for ${core}`);
  const lock = jsonAt(repo, sha, 'package-lock.json');
  if (lock.missing || lock.bad) problems.push('package-lock.json at the commit is missing or unreadable');
  else {
    const seen = [lock.value.version, lock.value.packages?.['']?.version];
    if (seen.some((v) => v !== core)) problems.push(`package-lock.json holds ${seen.map((v) => `'${v}'`).join(' and ')} but the tag is for ${core}`);
  }
  const addon = jsonAt(repo, sha, 'addon/addon.json');
  if (addon.missing || addon.bad) problems.push('addon/addon.json at the commit is missing or unreadable');
  else if (addon.value?.version !== core) problems.push(`addon/addon.json holds '${addon.value?.version}' but the tag is for ${core}`);
  const log = git(repo, 'show', `${sha}:CHANGELOG.md`);
  const section = log.code === 0 ? changelogSection(log.out, core) : null;
  if (section === null) problems.push(`CHANGELOG.md has no '## [${core}] - YYYY-MM-DD' section at the commit`);
  else if (section.trim() === '') problems.push(`the CHANGELOG.md section for ${core} is empty`);
  if (git(repo, 'merge-base', '--is-ancestor', sha, defaultBranch).code !== 0) problems.push(`the commit ${sha} is not on ${defaultBranch}`);
  if (stage === null) {
    const rcs = rcTags(repo, core);
    if (!Object.values(rcs).includes(sha)) {
      problems.push(`a final tag must be the commit of an existing v${core}-rc.N tag (found: ${Object.keys(rcs).sort().join(', ') || 'none'})`);
    }
  }
  return problems;
}

export function notes(repo, tag, ref) {
  const parsed = parseTag(tag);
  if (!parsed) throw new Error(`the tag '${tag}' is not a release tag`);
  const sha = commitOf(repo, ref);
  if (!sha) throw new Error(`cannot resolve ${ref}`);
  const log = git(repo, 'show', `${sha}:CHANGELOG.md`);
  const section = log.code === 0 ? changelogSection(log.out, parsed.core) : null;
  if (section === null) throw new Error(`CHANGELOG.md has no '## [${parsed.core}] - YYYY-MM-DD' section`);
  if (section.trim() === '') throw new Error(`the CHANGELOG.md section for ${parsed.core} is empty`);
  const head = parsed.stage === null ? `Version ${parsed.core}.` : `${STAGE_NAMES[parsed.stage]} ${parsed.number} of ${parsed.core}.`;
  return `${head}\n\n${section}\n`;
}

// The check runs from the output of `gh api ... --paginate`: one JSON object per page, written one after the other.
export function loadRuns(text) {
  const runs = [];
  let depth = 0; let start = -1; let inString = false; let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') { if (depth === 0) start = i; depth += 1; }
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) {
        const obj = JSON.parse(text.slice(start, i + 1));
        if (Array.isArray(obj.check_runs)) runs.push(...obj.check_runs);
      }
    }
  }
  return { check_runs: runs };
}

export function runsProblems(data, ignore, require) {
  const runs = Array.isArray(data?.check_runs) ? data.check_runs : [];
  const problems = [];
  const seen = new Set();
  for (const run of runs) {
    if (ignore.has(run.name)) continue;
    seen.add(run.name);
    if (run.status !== 'completed') problems.push(`check '${run.name}' has not finished (${run.status})`);
    else if (!OK_CONCLUSIONS.has(run.conclusion)) problems.push(`check '${run.name}' finished with ${run.conclusion}`);
  }
  for (const name of require) if (!seen.has(name)) problems.push(`the required check '${name}' is missing`);
  if (runs.length === 0) problems.push('the commit has no check runs');
  return problems;
}

function parseArgs(argv) {
  const args = { cmd: argv[0], ignore: [], require: [], repo: '.', defaultBranch: 'origin/main', preTag: false, tag: null, ref: null, json: null };
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    const value = () => { i += 1; if (i >= argv.length) throw new Error(`${a} needs a value`); return argv[i]; };
    if (a === '--tag') args.tag = value();
    else if (a === '--ref') args.ref = value();
    else if (a === '--repo') args.repo = value();
    else if (a === '--json') args.json = value();
    else if (a === '--default-branch') args.defaultBranch = value();
    else if (a === '--ignore') args.ignore.push(value());
    else if (a === '--require') args.require.push(value());
    else if (a === '--pre-tag') args.preTag = true;
    else throw new Error(`unknown argument ${a}`);
  }
  return args;
}

export function main(argv) {
  let args;
  try { args = parseArgs(argv); } catch (e) { console.error(e.message); return 2; }
  if (args.cmd === 'checks') {
    if (!args.json) { console.error('checks needs --json FILE'); return 2; }
    const problems = runsProblems(loadRuns(readFileSync(args.json, 'utf8')), new Set(args.ignore), args.require);
    for (const p of problems) console.log(`FAIL ${p}`);
    if (problems.length === 0) console.log('ok: every check run succeeded');
    return problems.length ? 1 : 0;
  }
  if (!['check', 'notes', 'rc-for'].includes(args.cmd) || !args.tag) { console.error('usage: release-check.js check|notes|rc-for --tag TAG | checks --json FILE'); return 2; }
  if (args.cmd === 'check') {
    const problems = check(args.repo, args.tag, args.ref, args.preTag, args.defaultBranch);
    for (const p of problems) console.log(`FAIL ${p}`);
    if (problems.length === 0) {
      const sha = args.preTag ? commitOf(args.repo, args.ref || 'HEAD') : commitOf(args.repo, `refs/tags/${args.tag}`);
      console.log(`ok: ${args.tag} is releasable at ${sha}${args.preTag ? ' (pre-tag check; no tag was needed)' : ''}`);
    }
    return problems.length ? 1 : 0;
  }
  if (args.cmd === 'notes') {
    try { process.stdout.write(notes(args.repo, args.tag, args.ref || `refs/tags/${args.tag}`)); } catch (e) { console.error(e.message); return 1; }
    return 0;
  }
  const parsed = parseTag(args.tag);
  if (!parsed || parsed.stage !== null) { console.error('rc-for takes a final tag vX.Y.Z'); return 2; }
  const sha = commitOf(args.repo, args.ref || `refs/tags/${args.tag}`);
  const mine = Object.entries(rcTags(args.repo, parsed.core)).filter(([, s]) => s === sha).map(([t]) => t);
  if (mine.length === 0) return 1;
  mine.sort((a, b) => parseTag(a).number - parseTag(b).number);
  console.log(mine[mine.length - 1]);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main(process.argv.slice(2)));
