// gitboard — a tiny local web dashboard for the git status of every repo under a root,
// and (since 2026-09-16) which Jayverse dev servers are up on this machine.
// Zero dependencies: Node built-ins only. Read-only toward git (never runs a git command that writes). The one thing it
// starts is a service's own dev server, from the fixed `run` entry below, when jay presses ▶ Run (2026-10-27).
//
//   node server.mjs                 # scans ~/work, ~/worktree, ~/work-codex; serves on :4321
//   PORT=5000 node server.mjs       # different port
//   GITBOARD_ROOTS=~/work:~/src node server.mjs   # scan multiple roots (colon-separated)

import { createServer } from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { readdir, stat, readFile } from 'node:fs/promises';
import { existsSync, openSync, closeSync, writeSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { join, dirname, basename, relative, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 4321;
const MAX_DEPTH = Number(process.env.GITBOARD_DEPTH) || 4;

// Roots to scan (colon-separated; ~ expands to home). Each root renders as its own section.
const DEFAULT_ROOTS = ['work', 'worktree', 'work-codex'].map((d) => join(homedir(), d)).join(':');
const ROOTS = (process.env.GITBOARD_ROOTS || DEFAULT_ROOTS)
  .split(':')
  .filter(Boolean)
  .map((p) => (p.startsWith('~') ? join(homedir(), p.slice(1)) : p));

// Directory names we never descend into.
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.next', 'dist', 'build', 'out', 'vendor',
  '.venv', 'venv', '__pycache__', '.cache', 'coverage', 'target', '.turbo',
]);

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

// --- git helpers ---------------------------------------------------------

// Run a git command in a repo. Read-only by construction (callers pass read-only verbs).
function git(dir, args) {
  return new Promise((resolve) => {
    execFile('git', ['-C', dir, ...args], { timeout: 8000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      resolve({ ok: !err, out: (stdout || '').toString() });
    });
  });
}

// Walk the roots looking for directories that contain a `.git` (dir OR file, so worktrees count).
// Once a repo is found we stop descending into it (its nested repos are submodules/worktrees).
async function discover() {
  const found = [];
  const seen = new Set();
  async function walk(dir, depth) {
    if (depth > MAX_DEPTH) return;
    if (existsSync(join(dir, '.git'))) {
      if (!seen.has(dir)) { seen.add(dir); found.push(dir); }
      return; // don't descend into a repo
    }
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      await walk(join(dir, e.name), depth + 1);
    }
  }
  for (const root of ROOTS) {
    if (existsSync(root)) await walk(root, 0);
  }
  found.sort();
  return found;
}

// Parse `git status --porcelain=v1 -b` into branch info + file buckets.
function parseStatus(text) {
  const lines = text.split('\n');
  const info = { branch: '', upstream: '', ahead: 0, behind: 0, detached: false, staged: [], modified: [], untracked: [] };
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('## ')) {
      let rest = line.slice(3);
      if (rest.startsWith('HEAD (no branch)')) { info.detached = true; info.branch = 'HEAD'; continue; }
      const noCommits = rest.match(/^No commits yet on (.+)$/);
      if (noCommits) { info.branch = noCommits[1].trim(); continue; }
      const bracket = rest.match(/\[(.+)\]\s*$/);
      if (bracket) {
        const a = bracket[1].match(/ahead (\d+)/); const b = bracket[1].match(/behind (\d+)/);
        if (a) info.ahead = Number(a[1]);
        if (b) info.behind = Number(b[1]);
        rest = rest.slice(0, bracket.index).trim();
      }
      if (rest.includes('...')) { const [br, up] = rest.split('...'); info.branch = br; info.upstream = up.trim(); }
      else info.branch = rest.trim();
      continue;
    }
    const code = line.slice(0, 2);
    const path = line.slice(3);
    if (code === '??') { info.untracked.push(path); continue; }
    const index = code[0], work = code[1];
    if (index !== ' ' && index !== '?') info.staged.push({ path, code });
    if (work !== ' ' && work !== '?') info.modified.push({ path, code });
  }
  return info;
}

function parseCommit(line) {
  if (!line) return null;
  const [hash, subject, when, author] = line.split('\u0000');
  return { hash, subject, when, author };
}

// Which scanned root a repo sits under (longest match wins) — the UI groups by this.
function rootOf(dir) {
  const hits = ROOTS.filter((r) => dir === r || dir.startsWith(r + '/'));
  hits.sort((a, b) => b.length - a.length);
  return hits[0] || dirname(dir);
}

// A LINKED worktree has a `.git` FILE holding `gitdir: <main>/.git/worktrees/<name>`.
// (A submodule also uses a .git file, but points at `.git/modules/…` — hence the marker check.)
// Reading the file beats shelling out to `git worktree list` for every repo.
const WT_MARKER = '/.git/worktrees/';
async function worktreeInfo(dir) {
  const gitPath = join(dir, '.git');
  let st;
  try { st = await stat(gitPath); } catch { return null; }
  if (!st.isFile()) return null;
  let text;
  try { text = await readFile(gitPath, 'utf8'); } catch { return null; }
  const m = text.match(/^gitdir:\s*(.+)$/m);
  if (!m) return null;
  const gitdir = resolve(dir, m[1].trim());   // may be relative (git --relative-paths)
  const i = gitdir.indexOf(WT_MARKER);
  if (i === -1) return null;
  const mainPath = gitdir.slice(0, i);
  return { mainPath, mainName: basename(mainPath) };
}

async function summarize(dir) {
  const [statusRes, logRes, worktree] = await Promise.all([
    git(dir, ['status', '--porcelain=v1', '-b']),
    git(dir, ['log', '-1', '--format=%h%x00%s%x00%cr%x00%an']),
    worktreeInfo(dir),
  ]);
  const s = parseStatus(statusRes.out);
  const last = logRes.ok ? parseCommit(logRes.out.trim()) : null;
  const dirty = s.staged.length + s.modified.length + s.untracked.length > 0;
  return {
    path: dir,
    name: basename(dir),
    parent: basename(dirname(dir)),
    root: rootOf(dir),
    worktree,          // { mainPath, mainName } when this IS a linked worktree
    worktrees: 0,      // how many linked worktrees point AT this repo (filled in below)
    branch: s.branch || '(unknown)',
    upstream: s.upstream,
    detached: s.detached,
    ahead: s.ahead,
    behind: s.behind,
    counts: { staged: s.staged.length, modified: s.modified.length, untracked: s.untracked.length },
    dirty,
    last,
  };
}

async function detail(dir) {
  const [statusRes, branchRes, logRes] = await Promise.all([
    git(dir, ['status', '--porcelain=v1', '-b']),
    git(dir, ['for-each-ref', '--sort=-committerdate', '--format=%(HEAD)%00%(refname:short)%00%(upstream:short)', 'refs/heads/']),
    git(dir, ['log', '-15', '--format=%h%x00%s%x00%cr%x00%an']),
  ]);
  const s = parseStatus(statusRes.out);
  const branches = branchRes.out.split('\n').filter(Boolean).map((l) => {
    const [head, name, up] = l.split('\u0000');
    return { name, upstream: up, current: head.trim() === '*' };
  });
  const commits = logRes.out.split('\n').filter(Boolean).map(parseCommit);
  return {
    staged: s.staged, modified: s.modified, untracked: s.untracked.map((path) => ({ path, code: '??' })),
    branches, commits,
  };
}

// --- repo page: every branch (jay, 2026-12-07) ----------------------------
//
// "make this site should show all the branches if I click a repo that should be a new page". Clicking a card opens
// /repo?path=…, which lists every local and remote branch with its last commit, its upstream state, how far it is
// ahead of / behind the repo's base branch, and which worktree has it checked out. Still read-only: for-each-ref,
// symbolic-ref and rev-parse only. `%(ahead-behind:…)` needs git 2.41+; on an older git those counts are left empty.

// The branch the others are compared with: origin/HEAD's name when there is a local branch of that name, else main,
// else master. None of them → null, and the page shows no "vs base" counts.
async function baseBranch(dir) {
  const head = await git(dir, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  const fromOrigin = head.ok ? head.out.trim().replace(/^origin\//, '') : '';
  for (const name of [...new Set([fromOrigin, 'main', 'master'].filter(Boolean))]) {
    if ((await git(dir, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`])).ok) return name;
  }
  return null;
}

const REF_FIELDS = ['%(HEAD)', '%(refname)', '%(refname:short)', '%(symref)', '%(upstream:short)', '%(upstream:track,nobracket)',
  '%(worktreepath)', '%(objectname:short)', '%(contents:subject)', '%(committerdate:relative)', '%(committerdate:unix)', '%(authorname)'];

function parseRef(line, withBase) {
  const f = line.split('\u0000');
  const [head, full, name, symref, upstream, track, worktreePath, hash, subject, when, unix, author, ab] = f;
  let vsBase = null;
  if (withBase && ab && /^\d+ \d+$/.test(ab.trim())) {
    const [ahead, behind] = ab.trim().split(' ').map(Number);
    vsBase = { ahead, behind };
  }
  return {
    full, name, symref, current: head.trim() === '*',
    upstream: upstream || null, track: track || '', worktreePath: worktreePath || null,
    last: { hash, subject, when, unix: Number(unix) || 0, author }, vsBase,
  };
}

async function branches(dir) {
  const base = await baseBranch(dir);
  const list = (fields) => git(dir, ['for-each-ref', '--sort=-committerdate', `--format=${fields.join('%00')}`, 'refs/heads/', 'refs/remotes/']);
  let withBase = !!base;
  let res = await list(base ? [...REF_FIELDS, `%(ahead-behind:refs/heads/${base})`] : REF_FIELDS);
  if (!res.ok && withBase) { withBase = false; res = await list(REF_FIELDS); }   // git < 2.41: no ahead-behind atom
  const refs = res.out.split('\n').filter(Boolean).map((l) => parseRef(l, withBase));
  const local = refs.filter((r) => r.full.startsWith('refs/heads/'));
  const remote = refs.filter((r) => r.full.startsWith('refs/remotes/') && !r.symref);   // drop origin/HEAD
  // A remote branch that some local branch tracks says so, so the two lists read as one picture.
  const trackedBy = new Map(local.filter((b) => b.upstream).map((b) => [b.upstream, b.name]));
  for (const r of remote) r.trackedBy = trackedBy.get(r.name) || null;
  // The checked-out branch first, then newest commit first (for-each-ref already sorted by date).
  local.sort((a, b) => (b.current - a.current) || (b.last.unix - a.last.unix));
  return { base, local, remote };
}

// --- services ------------------------------------------------------------
//
// "Which parts of Jayverse are actually up on this machine right now?" (jay,
// 2026-09-16). gitboard already answers that question for repositories; a repo
// being clean tells you nothing about whether its dev server is running, and
// jay was checking seven ports by hand.
//
// Ports are the source of truth here, not a config file: a dev server is
// identified by the port it binds, and that is exactly what the browser will
// try too. Keep this list in step with `localPort` in rabbit's lib/jayverse.ts
// — that file decides where the portal's cards point when it is served from a
// local or Tailscale address, so a disagreement between the two shows up as a
// dead link on jay's phone.
//
// Read-only by construction, like the git half: a GET, or an eth_chainId,
// and nothing else.
const SERVICES = [
  { key: 'rabbit',   name: 'Rabbit',        port: 3100, repo: 'rabbit',           blurb: 'the portal — /chains, /live, /game', run: { cwd: 'rabbit', cmd: ['pnpm', 'dev'] } },
  { key: 'verex',    name: 'Verex web',     port: 3000, repo: 'verex',            blurb: 'prediction market UI', run: { cwd: 'verex', cmd: ['pnpm', '--filter', '@verex/web', 'dev'] } },
  { key: 'verexapi', name: 'Verex API',     port: 4000, repo: 'verex',            blurb: 'order book + settlement', path: '/health', run: { cwd: 'verex', cmd: ['pnpm', '--filter', '@verex/api', 'dev'] } },
  { key: 'token',    name: 'Token/Exchange',port: 3070, repo: 'jayverse-token',   blurb: 'JYVE · jUSD constant-product pool', run: { cwd: 'jayverse-token/app', cmd: ['pnpm', 'dev'] } },
  { key: 'defi',     name: 'DeFi — jeETH',  port: 3030, repo: 'jayverse-defi',    blurb: 'liquid-staking vault and wrapper', run: { cwd: 'jayverse-defi', cmd: ['pnpm', 'dev'] } },
  { key: 'wallet',   name: 'Wallet',        port: 3060, repo: 'jayverse-wallet',  blurb: 'embedded wallet + MV3 extension', run: { cwd: 'jayverse-wallet', cmd: ['pnpm', 'dev'] } },
  { key: 'game',     name: 'Game',          port: 3050, repo: 'jayverse-game',    blurb: '3D street — Three.js, also embedded at Rabbit /game', run: { cwd: 'jayverse-game', cmd: ['pnpm', 'dev'] } },
  { key: 'number',   name: 'Number',        port: 3090, repo: 'jayverse-number',  blurb: 'maths and investment notes', run: { cwd: 'jayverse-number', cmd: ['pnpm', 'dev'] } },
  // x402 facilitator (2026-12-01): verifies and settles jUSD payments on the devnet for Rabbit's /api/x402/quote.
  { key: 'facilitator', name: 'x402 facilitator', port: 4402, repo: 'rabbit', blurb: 'x402 verify · settle — jUSD on the devnet', path: '/healthz', run: { cwd: 'rabbit', cmd: ['pnpm', 'facilitator'] } },
  { key: 'gitboard', name: 'gitboard',      port: 4321, repo: 'gitboard',         blurb: 'this dashboard' },
  // Alice briefly pinned openHost to `localhost`, because its page signs in to
  // Firebase and a 100.x address was not on Firebase's authorized list, so the
  // Tailscale link landed on auth/unauthorized-domain. jay then asked for the
  // Tailscale URL to work (2026-09-22), so the address was added to the
  // authorized domains and the pin came off — this row is now ordinary, and the
  // open link reaches the phone like every other one. Started with alice's
  // scripts/serve.sh, so "down" here usually means "not serving", not "broken".
  { key: 'alice',    name: 'Alice notes',   port: 4173, repo: 'alice',
    blurb: 'Knowledge Notes preview — scripts/serve.sh, repo root as Pages serves it',
    run: { cwd: 'alice', cmd: ['bash', 'scripts/serve.sh'] } },
  // The chain, probed as a chain rather than as a web page: a 404 from an RPC
  // endpoint would look like "down" when it is simply not a website.
  // ▶ Run (jay, 2026-11-02: "can you also add Run button to this"): the resume command from alice docs/memo.md §1 — the
  // Sepolia fork with its state file in ~/work, so the chain comes back as it was, never an empty one. SEPOLIA_RPC comes from
  // rabbit/.env at start time and never sits in this file; with no state file it refuses rather than fork a fresh chain.
  { key: 'anvil',    name: 'Anvil — Local', port: 8545, repo: null, kind: 'rpc',  blurb: "jay's working chain — do not kill",
    run: { cwd: '.', cmd: ['bash', '-c', 'test -f anvil-sepolia-state.json || { echo "no ~/work/anvil-sepolia-state.json — start it by hand (memo.md §1, first run)"; exit 1; }; ' +
      'set -a; . rabbit/.env; set +a; exec anvil --fork-url "$SEPOLIA_RPC" --chain-id 11155111 --state ./anvil-sepolia-state.json --state-interval 60'] } },
];

// A remote we depend on but do not run. Listed because "is it me or is it
// them" is the first question when a local page shows no chain data.
const REMOTE = [
  { key: 'devnet', name: 'Jayverse devnet', url: 'https://devnet.jaylabs.xyz/status', blurb: 'hosted Anvil, chain 313370' },
];

async function timed(fn) {
  const t0 = Date.now();
  try { const v = await fn(); return { ...v, ms: Date.now() - t0 }; }
  catch (e) { return { state: 'down', detail: String((e && e.message) || e), ms: Date.now() - t0 }; }
}

/** A dev server answering on a port. Anything below 500 counts as up — a
 *  redirect or a 404 is still a live server, and several of these redirect. */
function probeHttp(url) {
  return timed(async () => {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(2500) });
    return { state: res.status < 500 ? 'up' : 'error', code: res.status };
  });
}

/** A JSON-RPC endpoint. Reports the chain id, which is the useful fact. */
function probeRpc(url) {
  return timed(async () => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      signal: AbortSignal.timeout(2500),
    });
    const body = await res.json();
    if (!body || !body.result) return { state: 'error', code: res.status, detail: 'no result' };
    return { state: 'up', code: res.status, detail: `chain ${parseInt(body.result, 16)}` };
  });
}

/** The address the "open" links use. Probing goes to 127.0.0.1 because that
 *  is where the server is; the links go to the Tailscale address because that
 *  is where jay is — the dashboard is read from the phone and the home desktop
 *  as much as from this Mac, and a 127.0.0.1 link opened there points at the
 *  wrong machine (jay, 2026-09-16). Tailscale hands out addresses in the CGNAT
 *  block 100.64.0.0/10, so the interface carrying one of those is Tailscale.
 *  Override globally with GITBOARD_HOST, or per service with `openHost` when a
 *  service only works on one name; falls back to 127.0.0.1 when Tailscale is off. */
function linkHost() {
  if (process.env.GITBOARD_HOST) return process.env.GITBOARD_HOST;
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const [o1, o2] = a.address.split('.').map(Number);
      if (o1 === 100 && o2 >= 64 && o2 <= 127) return a.address;
    }
  }
  return '127.0.0.1';
}

// Cards are shown in alphabetical order by name (jay, 2026-09-22). Sorted here rather than by
// reordering SERVICES, because that array is grouped editorially and its comments explain why each
// entry sits where it does — sorting the output keeps both, and the list stays scannable as it grows.
// localeCompare, not `<`, so case and the em dash do not decide the order: 'gitboard' belongs
// between Game and Number, where the eye looks for it, not after every capitalised name.
const byName = (a, b) => a.name.localeCompare(b.name, 'en');

async function services() {
  const host = linkHost();
  const local = await Promise.all(SERVICES.map(async (svc) => {
    const url = `http://127.0.0.1:${svc.port}${svc.path || '/'}`;
    const r = svc.kind === 'rpc' ? await probeRpc(`http://127.0.0.1:${svc.port}`) : await probeHttp(url);
    const { run, ...pub } = svc;   // the command stays on the server
    return { ...pub, open: `http://${svc.openHost || host}:${svc.port}`, canRun: !!run, starting: r.state !== 'up' && starting(svc.key), ...r };
  }));
  const remote = await Promise.all(REMOTE.map(async (svc) => ({
    ...svc, open: svc.url, ...(await probeHttp(svc.url)),
  })));
  return { local: local.sort(byName), remote: remote.sort(byName), host, generatedAt: new Date().toISOString() };
}

// --- ▶ Run ------------------------------------------------------------------
//
// "can we add a run button that run the process" (jay, 2026-10-27, a screenshot of the cards). The page sends only a
// service key; the command is the fixed `run` entry above, so nothing typed in a browser ever reaches a shell. The process
// is detached (its own session, so a gitboard restart does not take it down) and writes to ~/Library/Logs/gitboard-run-<key>.log.
// Guards: POST only; a custom header a cross-site form or <img> cannot send without a CORS preflight, which this server never
// answers; and an Origin, when the browser sends one, must be this server's own host (the Mac, or its Tailscale address
// from the phone). Pressing Run on a service that is already up, or was started under 90 s ago and is still alive, does
// nothing.
const LOGS = join(homedir(), 'Library/Logs');
const started = new Map();   // key -> { pid, at }
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const starting = (key) => { const s = started.get(key); return !!s && Date.now() - s.at < 90000 && alive(s.pid); };

// The pids listening on a TCP port, never gitboard itself.
function listeners(port) {
  return new Promise((ok) => execFile('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], (err, out) =>
    ok([...new Set(String(out || '').split('\n').map(Number).filter((p) => p > 1 && p !== process.pid))])));
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// ▶ Run on a port something else still holds (jay, 2026-12-01: "make the gitboard kill the already used port"): a dev server
// that hung or lost its terminal keeps the port without answering, so the probe says "not running" and the new one dies with
// EADDRINUSE. Whatever listens on the card's own port is asked to stop (SIGTERM, so anvil still dumps its state), then
// SIGKILLed after 3 s. Only the card's port, and never gitboard's own — on 2026-12-01 the port in the way was 4321, gitboard's,
// leaked to the children through PORT (fixed below), and killing "the used port" there would have killed the dashboard.
async function freePort(port) {
  if (port === PORT) throw new Error(`:${port} is gitboard's own port`);
  const pids = await listeners(port);
  if (!pids.length) return [];
  for (const p of pids) { try { process.kill(p, 'SIGTERM'); } catch {} }
  for (let i = 0; i < 30 && (await listeners(port)).length; i++) await pause(100);
  for (const p of await listeners(port)) { try { process.kill(p, 'SIGKILL'); } catch {} }
  for (let i = 0; i < 10 && (await listeners(port)).length; i++) await pause(100);
  if ((await listeners(port)).length) throw new Error(`:${port} is still held after SIGKILL`);
  return pids;
}

function runService(svc, freed = []) {
  const cwd = join(homedir(), 'work', svc.run.cwd);
  if (!existsSync(cwd)) throw new Error(`no such folder: ~/work/${svc.run.cwd}`);
  const log = join(LOGS, `gitboard-run-${svc.key}.log`);
  const fd = openSync(log, 'a');
  writeSync(fd, `\n── gitboard ▶ Run ${new Date().toISOString()}${freed.length ? ` — freed :${svc.port} (stopped pid ${freed.join(', ')})` : ''}\n`);
  // launchd's PATH has node's bin and Homebrew; add Foundry, as an interactive shell would
  const PATH = [dirname(process.execPath), join(homedir(), '.foundry/bin'), process.env.PATH || '/usr/bin:/bin'].join(':');
  // PORT is the card's own port: gitboard's PORT=4321 (its launchd plist) used to leak into every child, and a dev script with
  // no -p of its own (Verex API and web) then tried 4321 and died with EADDRINUSE (2026-12-01). A script with -p ignores it.
  const child = spawn(svc.run.cmd[0], svc.run.cmd.slice(1), { cwd, detached: true, stdio: ['ignore', fd, fd], env: { ...process.env, PATH, PORT: String(svc.port) } });
  closeSync(fd);
  child.unref();
  started.set(svc.key, { pid: child.pid, at: Date.now() });
  return { pid: child.pid, log };
}

function sameOrigin(req) {
  if (req.headers['x-gitboard'] !== 'run') return false;
  const origin = req.headers.origin;
  if (!origin) return true;   // same-origin fetches may omit it; the custom header already ruled out a plain cross-site request
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

function readBody(req) {
  return new Promise((ok, no) => {
    let s = ''; req.on('data', (c) => { s += c; if (s.length > 4096) { no(new Error('too large')); req.destroy(); } });
    req.on('end', () => ok(s)); req.on('error', no);
  });
}

// --- http ----------------------------------------------------------------

function json(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

async function serveStatic(res, name) {
  const file = join(HERE, 'public', name);
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[extname(name)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404); res.end('not found');
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    if (url.pathname === '/api/repos') {
      const dirs = await discover();
      const repos = await Promise.all(dirs.map(summarize));
      // Back-link: a main repo shows how many linked worktrees it has.
      const byPath = new Map(repos.map((r) => [r.path, r]));
      for (const r of repos) {
        if (!r.worktree) continue;
        const main = byPath.get(r.worktree.mainPath);
        if (main) main.worktrees += 1;
      }
      return json(res, 200, { roots: ROOTS, home: homedir(), generatedAt: new Date().toISOString(), repos });
    }
    if (url.pathname === '/api/repo') {
      const path = url.searchParams.get('path') || '';
      // Only run git against a path we actually discovered — never arbitrary input.
      const dirs = await discover();
      if (!dirs.includes(path)) return json(res, 404, { error: 'unknown repo' });
      return json(res, 200, await detail(path));
    }
    if (url.pathname === '/api/branches') {
      const path = url.searchParams.get('path') || '';
      const dirs = await discover();   // same guard as /api/repo: only a discovered repo
      if (!dirs.includes(path)) return json(res, 404, { error: 'unknown repo' });
      const [summary, b] = await Promise.all([summarize(path), branches(path)]);
      return json(res, 200, { home: homedir(), repo: summary, ...b });
    }
    if (url.pathname === '/api/services') return json(res, 200, await services());
    if (url.pathname === '/api/run') {
      if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
      if (!sameOrigin(req)) return json(res, 403, { error: 'not from this dashboard' });
      let key = '';
      try { key = String(JSON.parse(await readBody(req) || '{}').key || ''); } catch { return json(res, 400, { error: 'bad body' }); }
      const svc = SERVICES.find((s) => s.key === key && s.run);
      if (!svc) return json(res, 404, { error: 'no run command for this service' });
      const now = await probeHttp(`http://127.0.0.1:${svc.port}${svc.path || '/'}`);
      if (now.state === 'up') return json(res, 409, { error: 'already running' });
      if (starting(svc.key)) return json(res, 409, { error: 'already starting' });
      if (svc.kind === 'rpc') {   // the chain ("do not kill"): never freed from here — say who holds the port instead
        const held = await listeners(svc.port);
        if (held.length) return json(res, 409, { error: `:${svc.port} is held by pid ${held.join(', ')} — the chain is never killed from gitboard` });
      }
      const freed = svc.kind === 'rpc' ? [] : await freePort(svc.port);   // held but not answering: stop the holder first
      return json(res, 200, { ok: true, freed, ...runService(svc, freed) });
    }
    if (url.pathname === '/' || url.pathname === '/index.html') return serveStatic(res, 'index.html');
    if (url.pathname === '/app.js') return serveStatic(res, 'app.js');
    if (url.pathname === '/repo' || url.pathname === '/repo.html') return serveStatic(res, 'repo.html');
    if (url.pathname === '/repo.js') return serveStatic(res, 'repo.js');
    if (url.pathname === '/style.css') return serveStatic(res, 'style.css');
    res.writeHead(404); res.end('not found');
  } catch (e) {
    json(res, 500, { error: String(e && e.message || e) });
  }
});

server.listen(PORT, () => {
  console.log(`gitboard → http://localhost:${PORT}`);
  console.log(`scanning: ${ROOTS.join(', ')}  (depth ${MAX_DEPTH})`);
});
