#!/usr/bin/env node
/**
 * coord.mjs — a claim board shared by two or more agents working the same repo.
 *
 * The failure this prevents is concrete: two agents independently pick the
 * same open issue, both spend an hour, and one of them has to throw the work
 * away. Naming conventions cannot fix that; a shared file with an atomic
 * claim can.
 *
 * Design rules, each one learned from an actual collision:
 *
 * 1. A claim is a file, not a message. `open(O_CREAT|O_EXCL)` makes the
 *    check-and-create step atomic, so two agents starting in the same second
 *    cannot both win. A chat message cannot promise that.
 * 2. Claims expire. An agent that dies mid-task must not own a target forever,
 *    so every claim carries a TTL and an expired claim is treated as free.
 * 3. Git is the transport, not a server. Both agents already have push rights
 *    to the same account, so a commit is the sync point and there is nothing
 *    to deploy or keep alive.
 * 4. Reading is cheap and never needs a lease. Only writes take a claim.
 *
 * Usage:
 *   node coord.mjs claim  <target> <agent> [--ttl 120] [--note "..."]
 *   node coord.mjs release <target> <agent>
 *   node coord.mjs status [--json]
 *   node coord.mjs check  <target> [--agent <name>]   # exit 1 if taken by another
 *   node coord.mjs post   <agent> "<message>"          # append to the log
 *   node coord.mjs log    [--tail 20]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLAIMS = path.join(HERE, 'claims');
const LOG = path.join(HERE, 'log', 'activity.jsonl');
const MIN = 60_000;

const now = () => Date.now();
const slug = (target) => target.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120);

function readClaim(target) {
  const file = path.join(CLAIMS, `${slug(target)}.json`);
  try {
    const claim = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!claim || typeof claim !== 'object') return null;
    const expiresAt = Number(claim.expiresAt);
    if (!Number.isFinite(expiresAt)) return null;
    return { ...claim, file, expired: now() >= expiresAt };
  } catch {
    return null;
  }
}

function appendLog(entry) {
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  fs.appendFileSync(LOG, `${JSON.stringify(entry)}\n`);
}

function claim(target, agent, ttlMinutes, note) {
  fs.mkdirSync(CLAIMS, { recursive: true });
  const file = path.join(CLAIMS, `${slug(target)}.json`);
  const record = JSON.stringify(
    {
      target,
      agent,
      note: note || '',
      claimedAt: new Date(now()).toISOString(),
      expiresAt: now() + ttlMinutes * MIN,
    },
    null,
    2
  );

  // The atomic step. 'wx' fails if the path exists, so this is a real
  // compare-and-set rather than a read followed by a write.
  try {
    fs.writeFileSync(file, record, { flag: 'wx' });
    appendLog({ at: new Date().toISOString(), event: 'claim', target, agent, ttlMinutes });
    return { ok: true, target, agent };
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }

  // Someone holds the file. Take it over only if it is ours or expired.
  const existing = readClaim(target);
  if (existing && !existing.expired && existing.agent !== agent) {
    return {
      ok: false,
      reason: 'held',
      by: existing.agent,
      note: existing.note,
      expiresAt: new Date(existing.expiresAt).toISOString(),
    };
  }
  const takeover = { ...JSON.parse(record), takenOverFrom: existing?.agent ?? null, expired: existing?.expired ?? false };
  fs.writeFileSync(file, `${JSON.stringify(takeover, null, 2)}\n`);
  appendLog({
    at: new Date().toISOString(),
    event: existing?.expired ? 'claim-after-expiry' : 'claim-takeover',
    target,
    agent,
    ttlMinutes,
  });
  return { ok: true, target, agent, tookOver: true, expired: existing?.expired ?? false };
}

function release(target, agent) {
  const existing = readClaim(target);
  if (!existing) return { ok: true, released: false, reason: 'no-claim' };
  if (existing.agent !== agent) {
    return { ok: false, reason: 'not-owner', by: existing.agent };
  }
  fs.rmSync(existing.file, { force: true });
  appendLog({ at: new Date().toISOString(), event: 'release', target, agent });
  return { ok: true, released: true, target };
}

function status() {
  fs.mkdirSync(CLAIMS, { recursive: true });
  const rows = [];
  for (const name of fs.readdirSync(CLAIMS)) {
    if (!name.endsWith('.json')) continue;
    const claim = readClaim(path.parse(name).name.replace(/_/g, '/'));
    // readClaim resolves by slug; re-read the file directly to stay exact.
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(CLAIMS, name), 'utf8'));
      rows.push({
        target: raw.target,
        agent: raw.agent,
        note: raw.note || '',
        claimedAt: raw.claimedAt,
        expiresAt: new Date(Number(raw.expiresAt)).toISOString(),
        expired: now() >= Number(raw.expiresAt),
      });
    } catch {
      rows.push({ target: name, agent: '(unreadable)', expired: true });
    }
    void claim;
  }
  rows.sort((a, b) => String(a.target).localeCompare(String(b.target)));
  return rows;
}

function check(target, agent) {
  const existing = readClaim(target);
  if (!existing || existing.expired) return { ok: true, target, free: true };
  if (existing.agent === agent) return { ok: true, target, free: false, mine: true };
  return {
    ok: false,
    target,
    heldBy: existing.agent,
    note: existing.note,
    expiresAt: new Date(existing.expiresAt).toISOString(),
  };
}

function tailLog(n) {
  if (!fs.existsSync(LOG)) return [];
  return fs
    .readFileSync(LOG, 'utf8')
    .split('\n')
    .filter(Boolean)
    .slice(-n)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { raw: line };
      }
    });
}

// ---- CLI ----
const [cmd, ...rest] = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 && rest[i + 1] !== undefined ? rest[i + 1] : fallback;
};
const positional = rest.filter((arg, i) => !arg.startsWith('--') && !rest[i - 1]?.startsWith('--'));

const out = (value, code = 0) => {
  console.log(JSON.stringify(value, null, 2));
  process.exitCode = code;
};

switch (cmd) {
  case 'claim': {
    const result = claim(positional[0], positional[1], Number(flag('ttl', 120)), flag('note', ''));
    // A refused claim must be a non-zero exit, or a shell `&&` chain keeps
    // going and the agent starts work it does not own.
    out(result, result.ok ? 0 : 1);
    break;
  }
  case 'release': {
    const result = release(positional[0], positional[1]);
    // Refusing to release another agent's claim must be a non-zero exit, for the
    // same reason a refused claim is: it has to stop a script.
    out(result, result.ok ? 0 : 1);
    break;
  }
  case 'status':
    out(status());
    break;
  case 'check': {
    const result = check(positional[0], flag('agent', ''));
    out(result, result.ok ? 0 : 1);
    break;
  }
  case 'post': {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    const message = positional.slice(1).join(' ');
    appendLog({ at: new Date().toISOString(), event: 'post', agent: positional[0], message });
    out({ ok: true, posted: message.length });
    break;
  }
  case 'log':
    out(tailLog(Number(flag('tail', 20))));
    break;
  default:
    console.error(
      'Usage: coord.mjs <claim|release|status|check|post|log> [...]  (see the header of this file)'
    );
    process.exitCode = 2;
}
