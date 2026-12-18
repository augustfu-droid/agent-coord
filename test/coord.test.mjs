import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'coord.mjs');

// Each test runs against a private copy so the real board is never touched.
function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-test-'));
  fs.copyFileSync(SRC, path.join(dir, 'coord.mjs'));
  fs.mkdirSync(path.join(dir, 'claims'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'log'), { recursive: true });
  return dir;
}

const run = (dir, args) => {
  try {
    const stdout = execFileSync(process.execPath, [path.join(dir, 'coord.mjs'), ...args], {
      encoding: 'utf8',
    });
    return { code: 0, json: JSON.parse(stdout) };
  } catch (err) {
    return { code: err.status ?? 1, json: err.stdout ? JSON.parse(err.stdout) : null };
  }
};

test('a claim succeeds and a second agent is refused with a non-zero exit', () => {
  const dir = sandbox();
  const first = run(dir, ['claim', 'repo#1', 'alpha', '--ttl', '60']);
  assert.equal(first.code, 0);
  assert.equal(first.json.ok, true);

  const second = run(dir, ['claim', 'repo#1', 'beta', '--ttl', '60']);
  // Non-zero exit is what stops a `&&` chain from starting duplicate work.
  assert.equal(second.code, 1);
  assert.equal(second.json.ok, false);
  assert.equal(second.json.by, 'alpha');
});

test('the same agent can re-claim its own target', () => {
  const dir = sandbox();
  run(dir, ['claim', 'repo#2', 'alpha', '--ttl', '60']);
  const again = run(dir, ['claim', 'repo#2', 'alpha', '--ttl', '60']);
  assert.equal(again.code, 0);
  assert.equal(again.json.ok, true);
});

test('exactly one of ten concurrent claims wins', async () => {
  const dir = sandbox();
  const script = path.join(dir, 'coord.mjs');
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [script, 'claim', 'race', `agent${i}`, '--ttl', '60']);
        let out = '';
        child.stdout.on('data', (d) => (out += d));
        child.on('close', (code) => {
          let json = null;
          try {
            json = JSON.parse(out);
          } catch {
            /* keep null */
          }
          resolve({ code, json });
        });
      })
    )
  );
  const winners = results.filter((r) => r.code === 0 && r.json?.ok === true);
  const losers = results.filter((r) => r.code !== 0);
  assert.equal(winners.length, 1, `expected 1 winner, got ${winners.length}`);
  assert.equal(losers.length, 9, `expected 9 refusals, got ${losers.length}`);
});

test('an expired claim can be taken over and is marked as such', () => {
  const dir = sandbox();
  // Write a claim that expired one minute ago, as a dead agent would leave.
  const claim = {
    target: 'repo#3',
    agent: 'ghost',
    note: '',
    claimedAt: new Date(Date.now() - 3600_000).toISOString(),
    expiresAt: Date.now() - 60_000,
  };
  fs.writeFileSync(path.join(dir, 'claims', 'repo_3.json'), JSON.stringify(claim));

  const taken = run(dir, ['claim', 'repo#3', 'alpha', '--ttl', '60']);
  assert.equal(taken.code, 0);
  assert.equal(taken.json.ok, true);
  assert.equal(taken.json.tookOver, true);
  assert.equal(taken.json.expired, true);
});

test('check reports free, mine, or held by another', () => {
  const dir = sandbox();
  assert.equal(run(dir, ['check', 'repo#4', '--agent', 'alpha']).json.free, true);

  run(dir, ['claim', 'repo#4', 'alpha', '--ttl', '60']);
  assert.equal(run(dir, ['check', 'repo#4', '--agent', 'alpha']).json.mine, true);

  const held = run(dir, ['check', 'repo#4', '--agent', 'beta']);
  assert.equal(held.code, 1);
  assert.equal(held.json.heldBy, 'alpha');
});

test('only the owner can release, and release frees the target', () => {
  const dir = sandbox();
  run(dir, ['claim', 'repo#5', 'alpha', '--ttl', '60']);

  const foreign = run(dir, ['release', 'repo#5', 'beta']);
  assert.equal(foreign.code, 1);
  assert.equal(foreign.json.reason, 'not-owner');

  const own = run(dir, ['release', 'repo#5', 'alpha']);
  assert.equal(own.code, 0);
  assert.equal(own.json.released, true);
  assert.equal(run(dir, ['check', 'repo#5', '--agent', 'beta']).json.free, true);
});

test('the log records both sides so the other agent can read the exchange', () => {
  const dir = sandbox();
  run(dir, ['claim', 'repo#6', 'alpha', '--ttl', '60']);
  run(dir, ['post', 'alpha', 'claiming repo#6']);
  run(dir, ['post', 'beta', 'ack, taking repo#7']);
  const log = run(dir, ['log', '--tail', '10']).json;
  const messages = log.filter((e) => e.event === 'post').map((e) => `${e.agent}:${e.message}`);
  assert.ok(messages.includes('alpha:claiming repo#6'));
  assert.ok(messages.includes('beta:ack, taking repo#7'));
});

test('target names with slashes and hashes map to a safe filename', () => {
  const dir = sandbox();
  const result = run(dir, ['claim', 'owner/repo#123', 'alpha', '--ttl', '60']);
  assert.equal(result.code, 0);
  const files = fs.readdirSync(path.join(dir, 'claims'));
  assert.equal(files.length, 1);
  assert.match(files[0], /^[A-Za-z0-9._-]+\.json$/);
});
