'use strict';

// Keeps the contributor guides for issues #2715-#2718 honest: every npm script,
// repo path and doc link they cite must exist, and they must not contain
// anything that looks like a credential.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const GUIDES = [
  'docs/contributing-nestjs-modules.md',
  'docs/frontend-proxy-routes.md',
  'docs/soroban-contract-testing-and-debugging.md',
  'docs/flaky-ci-troubleshooting.md',
];

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const scriptsOf = (dir) => readJson(path.join(dir, 'package.json')).scripts || {};

function missingScripts(markdown) {
  const missing = [];
  for (const line of markdown.split('\n')) {
    for (const match of line.matchAll(/npm run ([\w:.-]+)/g)) {
      const workspace = /--workspace=([\w-]+)/.exec(line.slice(match.index))?.[1];
      if (!(match[1] in scriptsOf(workspace || '.'))) {
        missing.push(`${workspace || 'root'}:${match[1]}`);
      }
    }
  }
  return missing;
}

const REPO_PATH = /^(?:xconfess-[a-z]+|docs|scripts|deployments|\.github)\/[^\s<>*]*$|^compose\.yaml$/;

// A cited path must exist, or be a git-ignored output location (dist, target, .env).
function pathIsValid(rel) {
  if (fs.existsSync(path.join(ROOT, rel))) return true;
  // Directory patterns (`target/`) only match with a trailing slash.
  return [rel, `${rel}/`].some(
    (candidate) => spawnSync('git', ['check-ignore', '-q', candidate], { cwd: ROOT }).status === 0,
  );
}

function missingPaths(markdown) {
  const cited = [...markdown.matchAll(/`([^`\n]+)`/g)]
    .map((m) => m[1].replace(/\/$/, ''))
    .filter((candidate) => REPO_PATH.test(candidate));
  return [...new Set(cited)].filter((rel) => !pathIsValid(rel));
}

const slug = (heading) =>
  heading.trim().toLowerCase().replace(/[^\w\s-]/g, '').replace(/\s/g, '-');

function brokenLinks(markdown, fromFile) {
  const broken = [];
  for (const [, target] of markdown.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^[a-z]+:/i.test(target)) continue;
    const [file, anchor] = target.split('#');
    const abs = file ? path.resolve(path.dirname(path.join(ROOT, fromFile)), file) : path.join(ROOT, fromFile);
    if (!fs.existsSync(abs)) {
      broken.push(target);
      continue;
    }
    if (anchor) {
      const headings = [...fs.readFileSync(abs, 'utf8').matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1]));
      if (!headings.includes(anchor)) broken.push(target);
    }
  }
  return broken;
}

const SECRET_PATTERNS = [
  ['Stellar secret seed', /\bS[A-Z2-7]{55}\b/],
  ['JWT', /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/],
  ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['live API key', /\b(?:sk|pk|rk)_live_\w+/],
  ['inline password', /password\s*[:=]\s*['"][^'"]{6,}['"]/i],
];

const secretFindings = (markdown) =>
  SECRET_PATTERNS.filter(([, pattern]) => pattern.test(markdown)).map(([name]) => name);

for (const guide of GUIDES) {
  const markdown = fs.readFileSync(path.join(ROOT, guide), 'utf8');

  test(`${guide}: every npm script exists`, () => {
    assert.deepEqual(missingScripts(markdown), []);
  });

  test(`${guide}: every cited repo path exists`, () => {
    assert.deepEqual(missingPaths(markdown), []);
  });

  test(`${guide}: every relative link and anchor resolves`, () => {
    assert.deepEqual(brokenLinks(markdown, guide), []);
  });

  test(`${guide}: contains no credential-like values`, () => {
    assert.deepEqual(secretFindings(markdown), []);
  });
}

// Self-tests: prove each check can fail, so a green run means something.
test('self-test: detectors flag bad input', () => {
  assert.deepEqual(missingScripts('npm run definitely:not-a-script'), ['root:definitely:not-a-script']);
  assert.deepEqual(missingScripts('npm run nope --workspace=xconfess-backend'), ['xconfess-backend:nope']);
  assert.deepEqual(missingPaths('see `docs/does-not-exist.md`'), ['docs/does-not-exist.md']);
  assert.deepEqual(brokenLinks('[x](CONTRIBUTOR_GUIDE.md#no-such-heading)', 'docs/x.md'), [
    'CONTRIBUTOR_GUIDE.md#no-such-heading',
  ]);
  // Built at runtime so no secret-shaped literal is committed.
  const fakeSeed = `S${'A'.repeat(55)}`;
  assert.deepEqual(secretFindings(`STELLAR_SERVER_SECRET=${fakeSeed}`), ['Stellar secret seed']);
});
