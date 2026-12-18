// gitboard repo page (jay, 2026-12-07: "show all the branches if I click a repo — that should be a new page").
// /repo?path=<repo>: every local and remote branch, then the changed files and recent commits that the card used to
// expand to. Data: /api/branches (the card summary + every branch) and /api/repo (files + commits).
const path = new URLSearchParams(location.search).get('path') || '';
const $ = (id) => document.getElementById(id);
const q = $('q');
const hideMerged = $('hideMerged');
const auto = $('auto');

let data = null;   // /api/branches
let det = null;    // /api/repo
let home = '';
let timer = null;

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const tilde = (p) => (home && p && p.startsWith(home) ? '~' + p.slice(home.length) : p || '');

// ── header: the same facts as the card ───────────────────────────────────

function trackHtml(r) {
  if (r.detached) return '<span class="track">detached HEAD</span>';
  if (!r.upstream) return '<span class="track">no upstream</span>';
  const parts = [];
  if (r.ahead) parts.push(`<span class="ahead">↑${r.ahead}</span>`);
  if (r.behind) parts.push(`<span class="behind">↓${r.behind}</span>`);
  return `<span class="track" title="vs ${esc(r.upstream)}">${parts.join(' ') || 'in sync'}</span>`;
}

function countsHtml(c) {
  const bits = [];
  if (c.staged) bits.push(`<span class="s">●${c.staged} staged</span>`);
  if (c.modified) bits.push(`<span class="m">●${c.modified} modified</span>`);
  if (c.untracked) bits.push(`<span class="u">●${c.untracked} untracked</span>`);
  return bits.length ? `<span class="counts">${bits.join('')}</span>` : '';
}

function headHtml(r) {
  const cls = r.dirty ? 'dirty' : 'clean';
  const wt = r.worktree ? `<span class="wt" title="linked worktree of ${esc(r.worktree.mainPath)}">⧉ ${esc(r.worktree.mainName)}</span>` : '';
  return `
    <span class="name">${esc(r.name)}</span>
    <span class="parent">${esc(r.parent)}/</span>
    ${wt}
    <span class="badge ${cls}">${r.dirty ? 'DIRTY' : 'clean'}</span>
    <span class="${r.detached ? 'branch detached' : 'branch'}">⎇ ${esc(r.branch)}</span>
    ${trackHtml(r)}
    ${countsHtml(r.counts)}`;
}

// ── branch rows ──────────────────────────────────────────────────────────

// How far a branch is from the base branch. ↑ = commits only on this branch, ↓ = commits on base it doesn't have.
// ↑0 means everything on it is already in base: "merged".
function vsHtml(b) {
  const base = data.base;
  if (!base || !b.vsBase) return '<span class="vs">—</span>';
  if (b.name === base) return '<span class="chip base">base</span>';
  const { ahead, behind } = b.vsBase;
  if (!ahead && !behind) return `<span class="vs">same as ${esc(base)}</span>`;
  const bits = [];
  if (ahead) bits.push(`<span class="ahead">↑${ahead}</span>`);
  if (behind) bits.push(`<span class="behind">↓${behind}</span>`);
  if (!ahead) bits.push('<span class="chip merged">merged</span>');
  return `<span class="vs" title="vs ${esc(base)}: ${ahead} ahead, ${behind} behind">${bits.join(' ')}</span>`;
}

function upstreamHtml(b) {
  if (!b.upstream) return '<span>no upstream</span>';
  if (b.track === 'gone') return `<span>→ ${esc(b.upstream)}</span><span class="chip gone">upstream gone</span>`;
  const t = b.track ? b.track.replace('ahead ', '↑').replace('behind ', '↓').replace(', ', ' ') : 'in sync';
  return `<span>→ ${esc(b.upstream)} · ${esc(t)}</span>`;
}

// A branch checked out in another worktree says where (git refuses to check it out a second time).
function worktreeHtml(b) {
  if (!b.worktreePath || b.worktreePath === path) return '';
  // ~/work-codex/rabbit, not just "rabbit": a worktree folder can share the repo's own name.
  return `<span class="wt" title="checked out in ${esc(b.worktreePath)}">⧉ ${esc(tilde(b.worktreePath))}</span>`;
}

function rowHtml(b, kind) {
  const sub = kind === 'local'
    ? `${b.current ? '<span class="chip cur">checked out here</span>' : ''}${worktreeHtml(b)}${upstreamHtml(b)}`
    : (b.trackedBy ? `<span>local: ${esc(b.trackedBy)}</span>` : '<span>no local branch</span>');
  return `
    <div class="brow${b.current ? ' current' : ''}">
      <div><div class="bname">${esc(b.name)}</div><div class="bsub">${sub}</div></div>
      <div>${vsHtml(b)}</div>
      <div class="blast">
        <div class="line"><span class="h">${esc(b.last.hash)}</span><span class="subj" title="${esc(b.last.subject)}">${esc(b.last.subject)}</span></div>
        <div>${esc(b.last.when)} · ${esc(b.last.author)}</div>
      </div>
    </div>`;
}

function visible(list) {
  const term = q.value.trim().toLowerCase();
  return list.filter((b) => {
    if (term && !`${b.name} ${b.upstream || ''} ${b.trackedBy || ''}`.toLowerCase().includes(term)) return false;
    if (hideMerged.checked && b.vsBase && b.vsBase.ahead === 0 && !b.current && b.name !== data.base) return false;
    return true;
  });
}

function listHtml(title, all, kind) {
  const items = visible(all);
  const count = items.length === all.length ? `${all.length}` : `${items.length} of ${all.length}`;
  const head = `<div class="brow head"><div>Branch</div><div>vs ${esc(data.base || 'base')}</div><div>Last commit</div></div>`;
  const body = items.length ? `${head}${items.map((b) => rowHtml(b, kind)).join('')}` : '<div class="spin">None.</div>';
  return `<h2>${title} (${count})</h2>${body}`;
}

// ── files + commits (what the card's expand used to show) ────────────────

function fileList(items, cls) {
  if (!items.length) return '';
  const li = items.map((f) => `<li><span class="code">${esc(f.code)}</span><span>${esc(f.path)}</span></li>`).join('');
  return `<ul class="files ${cls}">${li}</ul>`;
}

function filesHtml(d) {
  const n = d.staged.length + d.modified.length + d.untracked.length;
  if (!n) return '<h2>Changed files</h2><div class="spin">Working tree clean.</div>';
  return `<h2>Changed files (${n})</h2>${fileList(d.staged, 'staged')}${fileList(d.modified, 'modified')}${fileList(d.untracked, 'untracked')}`;
}

function commitsHtml(d) {
  const li = d.commits.map((c) =>
    `<li><span class="h">${esc(c.hash)}</span><span class="subj">${esc(c.subject)}</span><span>${esc(c.when)}</span></li>`).join('');
  return `<h2>Recent commits on ${esc(data.repo.branch)}</h2><ul class="commits">${li || '<li>none</li>'}</ul>`;
}

function render() {
  if (!data) return;
  $('head').innerHTML = headHtml(data.repo);
  $('local').innerHTML = listHtml('Local branches', data.local, 'local');
  $('remote').innerHTML = listHtml('Remote branches', data.remote, 'remote');
  if (det) {
    $('files').innerHTML = filesHtml(det);
    $('commits').innerHTML = commitsHtml(det);
  }
}

function fail(msg) {
  $('page').hidden = true;
  $('empty').hidden = false;
  $('empty').innerHTML = `${esc(msg)} <a class="back" href="/">← back to gitboard</a>`;
}

async function load() {
  if (!path) return fail('No repo given.');
  $('meta').textContent = 'refreshing…';
  const enc = encodeURIComponent(path);
  try {
    const [b, d] = await Promise.all([fetch(`/api/branches?path=${enc}`), fetch(`/api/repo?path=${enc}`)]);
    if (b.status === 404) return fail(`Not a repo gitboard knows: ${path}`);
    data = await b.json();
    det = d.ok ? await d.json() : null;
    home = data.home || '';
    document.title = `${data.repo.name} · gitboard`;
    $('path').textContent = tilde(path);
    render();
    $('meta').textContent = `${data.local.length} local · ${data.remote.length} remote · ${new Date().toLocaleTimeString()}`;
  } catch {
    $('meta').textContent = 'failed to reach server';
  }
}

function schedule() {
  clearInterval(timer);
  if (auto.checked) timer = setInterval(load, 10000);
}

q.addEventListener('input', render);
hideMerged.addEventListener('change', render);
auto.addEventListener('change', schedule);
$('refresh').addEventListener('click', load);

load();
schedule();
