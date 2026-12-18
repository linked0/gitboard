# gitboard

A tiny local web dashboard that shows the git status of **every repo under a root** — current
branch, ahead/behind vs upstream, and changed files — so you don't have to `cd` around the
terminal to check them.

Zero dependencies (Node built-ins only). **Read-only**: it never runs a git command that writes.

**▶ Run** (2026-10-27): a service card that is not running has a Run button. It starts that service's fixed `run`
command from `SERVICES` in `server.mjs` (e.g. `pnpm dev` in its repo), detached, logging to
`~/Library/Logs/gitboard-run-<key>.log`. The browser sends only the service key, never a command; `POST /api/run`
requires the `x-gitboard: run` header and, when an `Origin` is sent, this server's own host, so another website cannot
trigger it. Anvil has no Run on purpose: how the working chain is started is jay's call.

## Run

```bash
node server.mjs           # scans ~/work, ~/worktree, ~/work-codex — opens on http://localhost:4321
# or
npm start
```

Then open http://localhost:4321.

## Options (env vars)

| Var | Default | What |
| --- | --- | --- |
| `PORT` | `4321` | HTTP port |
| `GITBOARD_ROOTS` | `~/work:~/worktree:~/work-codex` | Colon-separated roots to scan (e.g. `~/work:~/src`) |
| `GITBOARD_DEPTH` | `4` | How deep to look for `.git` under each root |
| `GITBOARD_HOST` | Tailscale IPv4, else `127.0.0.1` | Host used in the Services "open" links (probing always uses 127.0.0.1) |

A single service can override that host with `openHost` in `SERVICES`, for a service that only works
on one name. Nothing uses it at present: Alice did, until its Tailscale address was added to
Firebase's authorized domains and the pin became unnecessary.

## What it shows

- **Sections:** one titled, rule-separated section per scanned root. A root that holds only linked
  worktrees (`~/worktree`, `~/work-codex`) is tinted, so derived checkouts never read as primary repos.
- **Worktrees:** a linked worktree's card carries a `⧉ <main repo>` chip; the main repo's card
  carries a `⧉ <n>` chip for how many hang off it. Filtering by a repo name also finds its worktrees.
- **Dashboard:** one card per repo — name, current branch, ahead/behind, a dirty/clean badge, and
  counts of staged / modified / untracked files, plus the last commit. Dirty repos sort first.
- **Click a card** to open its **repo page** (`/repo?path=…`, 2026-12-07). The page lists every local and remote branch.
  - Each local branch shows its upstream state (↑/↓, or "upstream gone") and any other worktree it is checked out in.
  - Each remote branch says which local branch tracks it.
  - Every row shows how far the branch is from the base branch (origin/HEAD's name, else `main`, else `master`). ↑0 is
    marked "merged", and "Hide merged" hides those rows.
  - Below the branches: the changed files and the recent commits.
  - ⌘/Ctrl-click or middle-click opens the page in a new tab.
- **Controls:** filter by name, "dirty only" toggle, auto-refresh (every 5s), manual refresh.

## How it works

A linked worktree is spotted without an extra git call: its `.git` is a *file* holding
`gitdir: <main>/.git/worktrees/<name>`, which names the main repo (a submodule's `.git` file points
at `.git/modules/…` instead, so the two don't get confused).

`server.mjs` walks the roots for directories containing a `.git`, runs read-only git commands
(`status --porcelain -b`, `log`, `for-each-ref`) in each, and serves the parsed result as JSON to
the static page in `public/`. The detail endpoints (`/api/repo`, `/api/branches`) only run git against a path that was
actually discovered — never arbitrary input. The branch list is one `for-each-ref` over `refs/heads/` and
`refs/remotes/`, with `%(ahead-behind:<base>)`, which needs git 2.41 or later. On an older git the "vs base" column
shows "—".

## Roadmap (v2, not built yet)

- Inline diffs per file.
- Optional write actions (stage / commit / switch branch).
- File-watching for instant updates instead of polling.
