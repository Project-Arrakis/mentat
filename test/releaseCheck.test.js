// scripts/release-check.js: the release checks of the organization's release requirement (Requirement 34). Each test builds a small git repository in a scratch folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTag, check, notes, loadRuns, runsProblems, changelogSection, main } from '../scripts/release-check.js';

const CHANGELOG = '# Changelog\n\n## Unreleased\n\n- later\n\n## [0.1.0] - 2026-12-10\n\n### Added\n\n- the first thing\n\n## [0.0.9] - 2026-12-01\n\n- older\n';

function lock(version) {
  return JSON.stringify({ name: 'mentat', version, lockfileVersion: 3, packages: { '': { name: 'mentat', version } } }, null, 2) + '\n';
}

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'release-check-'));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't' };
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env });
  const write = (name, text) => writeFileSync(join(dir, name), text);
  const commit = (message) => { git('add', '-A'); git('-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message); return git('rev-parse', 'HEAD').trim(); };
  const tag = (name, annotated = true) => (annotated ? git('-c', 'commit.gpgsign=false', 'tag', '-a', name, '-m', name) : git('tag', name));
  git('init', '-q', '-b', 'main');
  write('package.json', JSON.stringify({ name: 'mentat', version: '0.1.0' }) + '\n');
  write('package-lock.json', lock('0.1.0'));
  write('CHANGELOG.md', CHANGELOG);
  mkdirSync(join(dir, 'addon'));
  write('addon/addon.json', JSON.stringify({ id: 'x', version: '0.1.0' }) + '\n');
  const sha = commit('release 0.1.0');
  git('update-ref', 'refs/remotes/origin/main', sha);
  return { dir, git, write, commit, tag, sha, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const problems = (r, tagName, opts = {}) => check(r.dir, tagName, opts.ref, opts.preTag || false, 'origin/main');

test('tag shapes', () => {
  assert.deepEqual(parseTag('v0.1.0'), { core: '0.1.0', stage: null, number: null });
  assert.deepEqual(parseTag('v12.0.3-rc.10'), { core: '12.0.3', stage: 'rc', number: 10 });
  assert.deepEqual(parseTag('v1.0.0-beta.1'), { core: '1.0.0', stage: 'beta', number: 1 });
  for (const bad of ['1.0.0', 'v1.0', 'v01.0.0', 'v1.0.0-rc1', 'v1.0.0-rc.0', 'v1.0.0-rc.01', 'v1.0.0-final.1', 'v1.0.0+build', 'design/v1.0.0', '']) {
    assert.equal(parseTag(bad), null, bad);
  }
});

test('a candidate tag on a good commit passes before and after tagging', () => {
  const r = makeRepo();
  try {
    assert.deepEqual(problems(r, 'v0.1.0-beta.1', { preTag: true }), []);
    r.tag('v0.1.0-beta.1');
    assert.deepEqual(problems(r, 'v0.1.0-beta.1'), []);
  } finally { r.cleanup(); }
});

test('the stage is never in the manifest and the lockfile must agree', () => {
  const r = makeRepo();
  try {
    r.write('package.json', JSON.stringify({ name: 'mentat', version: '0.1.0-rc.1' }) + '\n');
    r.git('update-ref', 'refs/remotes/origin/main', r.commit('stage in the manifest'));
    assert.ok(problems(r, 'v0.1.0-rc.1', { preTag: true }).some((p) => p.includes('never a stage')));
    r.write('package.json', JSON.stringify({ name: 'mentat', version: '0.1.0' }) + '\n');
    r.write('package-lock.json', lock('0.0.9'));
    r.git('update-ref', 'refs/remotes/origin/main', r.commit('old lockfile'));
    assert.ok(problems(r, 'v0.1.0-rc.1', { preTag: true }).some((p) => p.includes('package-lock.json holds')));
  } finally { r.cleanup(); }
});

test('the add-on manifest must hold the same X.Y.Z', () => {
  const r = makeRepo();
  try {
    r.write('addon/addon.json', JSON.stringify({ id: 'x', version: '0.1.0-rc.1' }) + '\n');
    r.git('update-ref', 'refs/remotes/origin/main', r.commit('stage in the add-on manifest'));
    assert.ok(problems(r, 'v0.1.0-rc.1', { preTag: true }).some((p) => p.includes('addon/addon.json holds')));
  } finally { r.cleanup(); }
});

test('a version that differs from the tag is refused', () => {
  const r = makeRepo();
  try {
    assert.ok(problems(r, 'v0.2.0-rc.1', { preTag: true }).some((p) => p.includes('package.json is 0.1.0 but the tag is for 0.2.0')));
  } finally { r.cleanup(); }
});

test('a missing or undated changelog section is refused', () => {
  const r = makeRepo();
  try {
    r.write('CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n## 0.1.0\n\n- no brackets, no date\n');
    r.git('update-ref', 'refs/remotes/origin/main', r.commit('no date'));
    assert.ok(problems(r, 'v0.1.0-rc.1', { preTag: true }).some((p) => p.includes("no '## [0.1.0] - YYYY-MM-DD' section")));
  } finally { r.cleanup(); }
});

test('a commit that is not on the default branch is refused', () => {
  const r = makeRepo();
  try {
    r.write('a.txt', 'x\n');
    r.commit('not merged');
    assert.ok(problems(r, 'v0.1.0-rc.1', { preTag: true }).some((p) => p.includes('is not on origin/main')));
  } finally { r.cleanup(); }
});

test('a lightweight tag and a missing tag are refused; a tag must point at the given commit', () => {
  const r = makeRepo();
  try {
    r.tag('v0.1.0-rc.1', false);
    assert.ok(problems(r, 'v0.1.0-rc.1').some((p) => p.includes('not an annotated tag')));
    assert.ok(problems(r, 'v0.1.0-rc.2').some((p) => p.includes('cannot resolve')));
    r.git('tag', '-d', 'v0.1.0-rc.1');
    r.tag('v0.1.0-rc.1');
    r.write('a.txt', 'x\n');
    r.commit('later');
    assert.ok(problems(r, 'v0.1.0-rc.1', { ref: 'HEAD' }).some((p) => p.includes('not at')));
    assert.deepEqual(problems(r, 'v0.1.0-rc.1', { ref: r.sha }), []);
  } finally { r.cleanup(); }
});

test('a final tag needs a candidate tag on the same commit', () => {
  const r = makeRepo();
  try {
    assert.ok(problems(r, 'v0.1.0', { preTag: true }).some((p) => p.includes('existing v0.1.0-rc.N tag')));
    r.tag('v0.1.0-rc.1');
    assert.deepEqual(problems(r, 'v0.1.0', { preTag: true }), []);
    r.tag('v0.1.0');
    assert.deepEqual(problems(r, 'v0.1.0'), []);
  } finally { r.cleanup(); }
});

test('a final tag on another commit than the candidate is refused, and another version\'s candidate does not count', () => {
  const r = makeRepo();
  try {
    r.tag('v0.1.0-rc.1');
    r.write('a.txt', 'fix\n');
    r.git('update-ref', 'refs/remotes/origin/main', r.commit('a fix after the candidate'));
    assert.ok(problems(r, 'v0.1.0', { preTag: true }).some((p) => p.includes('existing v0.1.0-rc.N tag')));
    r.tag('v0.2.0-rc.1');
    assert.ok(problems(r, 'v0.1.0', { preTag: true }).some((p) => p.includes('existing v0.1.0-rc.N tag')));
  } finally { r.cleanup(); }
});

test('the pre-tag check refuses a name that is already taken, and an empty changelog section', () => {
  const r = makeRepo();
  try {
    r.tag('v0.1.0-beta.1');
    assert.ok(problems(r, 'v0.1.0-beta.1', { preTag: true }).some((p) => p.includes('already exists')));
    assert.deepEqual(problems(r, 'v0.1.0-beta.2', { preTag: true }), []);
    r.write('CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n## [0.1.0] - 2026-12-10\n\n## [0.0.9] - 2026-12-01\n\n- older\n');
    r.git('update-ref', 'refs/remotes/origin/main', r.commit('empty section'));
    assert.ok(problems(r, 'v0.1.0-beta.2', { preTag: true }).some((p) => p.includes('is empty')));
    assert.throws(() => notes(r.dir, 'v0.1.0-beta.2', 'HEAD'), /empty/);
  } finally { r.cleanup(); }
});

test('a lightweight candidate tag does not make a final possible', () => {
  const r = makeRepo();
  try {
    r.tag('v0.1.0-rc.1', false);
    assert.ok(problems(r, 'v0.1.0', { preTag: true }).some((p) => p.includes('existing v0.1.0-rc.N tag')));
  } finally { r.cleanup(); }
});

test('notes are the changelog section with a first line for the candidate', () => {
  const r = makeRepo();
  try {
    const text = notes(r.dir, 'v0.1.0-rc.2', r.sha);
    assert.ok(text.startsWith('Release candidate 2 of 0.1.0.\n\n'), text);
    assert.match(text, /the first thing/);
    assert.doesNotMatch(text, /older/);
    assert.doesNotMatch(text, /later/);
    assert.ok(notes(r.dir, 'v0.1.0', r.sha).startsWith('Version 0.1.0.\n'));
    assert.ok(notes(r.dir, 'v0.1.0-beta.1', r.sha).startsWith('Beta 1 of 0.1.0.\n'));
    assert.throws(() => notes(r.dir, 'v0.3.0-rc.1', r.sha));
    assert.equal(changelogSection(CHANGELOG, '0.5.0'), null);
  } finally { r.cleanup(); }
});

test('the check-run gate, and pages written one after the other', () => {
  const good = { check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }, { name: 'optional', status: 'completed', conclusion: 'skipped' }] };
  assert.deepEqual(runsProblems(good, new Set(), ['test']), []);
  const bad = { check_runs: [{ name: 'test', status: 'completed', conclusion: 'failure' }, { name: 'scan', status: 'in_progress', conclusion: null }, { name: 'release', status: 'in_progress', conclusion: null }] };
  const out = runsProblems(bad, new Set(['release']), ['test', 'picture-size']);
  assert.equal(out.length, 3, out.join('; '));
  assert.ok(runsProblems({ check_runs: [] }, new Set(), []).length > 0);
  const pages = `${JSON.stringify({ check_runs: [{ name: 'a "quoted" } name', status: 'completed', conclusion: 'success' }] })}\n${JSON.stringify({ check_runs: [{ name: 'b', status: 'completed', conclusion: 'failure' }] })}\n`;
  const data = loadRuns(pages);
  assert.deepEqual(data.check_runs.map((x) => x.name), ['a "quoted" } name', 'b']);
  assert.equal(runsProblems(data, new Set(), []).length, 1);
  assert.deepEqual(loadRuns('').check_runs, []);
});

test('the command line: exit codes and the version files of this repository', () => {
  const r = makeRepo();
  try {
    const file = join(r.dir, 'runs.json');
    writeFileSync(file, JSON.stringify({ check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] }));
    const quiet = (fn) => { const log = console.log; console.log = () => {}; try { return fn(); } finally { console.log = log; } };
    assert.equal(quiet(() => main(['checks', '--json', file, '--require', 'test'])), 0);
    assert.equal(quiet(() => main(['checks', '--json', file, '--require', 'nothing'])), 1);
    assert.equal(quiet(() => main(['check', '--tag', 'v0.1.0-rc.1', '--repo', r.dir, '--pre-tag'])), 0);
    assert.equal(quiet(() => main(['check', '--tag', 'nonsense', '--repo', r.dir, '--pre-tag'])), 1);
    const err = console.error; console.error = () => {};
    try { assert.equal(main(['check', '--bogus']), 2); assert.equal(main(['check']), 2); } finally { console.error = err; }
  } finally { r.cleanup(); }
});
