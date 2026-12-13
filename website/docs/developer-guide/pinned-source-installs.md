# Installing a pinned source commit

A source checkout can be two different things: a development tree that carries
uncommitted work, or an installation that must correspond to one tested commit.
Mixing them means `hermes --version` reports `dirty`, `hermes update` has local
changes to park, and nobody can tell which code a running gateway is serving.
This page covers building a durable installation from an exact commit, the
boundary between source and installation state, the launcher wrappers that
select an installation, backup before a switch, and how to roll back the
wrappers, the running processes and the state a switch can migrate.

The mechanisms are the ones the installers and `hermes update` already use. No
separate installer exists, and none is needed: a source installation is a git
checkout plus PM's Python selection, the published launchers, and the built
frontends.

## What an installation contains

| Path (relative to the checkout) | Produced by | Tracked in git |
|---|---|---|
| Source files | `git checkout <commit>` | yes |
| `install-stamp.json` | the install/update completion (`hermes_cli/source_stamp.py`) | no (`.gitignore`) |
| `.hermes/bin/hermes`, `.hermes/bin/hermes-acp` | `publish_launchers` → `hermes_cli/_launchers.py` | no (`.gitignore`) |
| `ui-tui/dist/entry.js` | `scripts/build/tui.mjs` from the prepared workspace | no (`ui-tui/.gitignore`) |
| `hermes_cli/web_dist/` | `scripts/build/web.mjs` | no (`.gitignore`) |
| `node_modules/` | `scripts/build/node-deps.mjs` (pnpm, `--frozen-lockfile`) | no |
| Python environment | PM, under `installs/<install_key>/environments/<generation>/` in the data root | no |
| Tool store (`python`, `node`, `pnpm`, `ripgrep`, `ffmpeg`, …) | PM, under `HERMES_RUNTIME_DIR` (default `<data root>/tools`) | no |
| `uv-cache/` in a payload | `hermes pm bundle` only | no |

Every generated path above is gitignored, so a correct installation has an empty
`git status --short`. That is the cheapest way to tell an installation from a
development tree: a development tree shows its local work, an installation shows
nothing.

`installs/<install_key>` derives from the checkout's canonical path, so two
checkouts never share a Python selection. The tool store can be shared — entries
are hash-verified — so two installations pointed at the same `HERMES_RUNTIME_DIR`
do not download Python, Node or ffmpeg again.

**Durable** means four things beyond a working checkout: a persistent path (not
a memory disk such as `/dev/shm`, which a reboot clears), an exact `--commit`
pin that never moves, the supported v1 tooling (`scripts/install.sh`,
`python -m pm.cli install`, `hermes_cli/source_completion.py`) rather than a
hand-made environment or a developer activation, and a data home chosen
deliberately — the existing user home when config and conversations must carry
over, a fresh one when they must not. A candidate on a memory disk is a smoke
target; it is not the installation.

A git worktree can be an installation's checkout mechanically — the install on
the host this page was validated on is a linked worktree — but a worktree that
carries edits is a development tree. The two roles are told apart by state, not
by the shape of `.git`:

| | Installation | Development tree |
|---|---|---|
| `HEAD` | detached at the pinned commit | a branch that moves |
| `git status --short` | empty | the work in progress |
| `hermes --version` | the commit, no `.dirty` | often `.dirty` |
| Dependencies | PM environment under the data home, generated launchers | `.venv`, `source ./activate` |
| Data home | chosen for the installation and named at every launch | separate from the installation's |
| Moving forward | re-run the installer at the new pin | rebase, merge or pull by hand |

## The source and installation boundary

Git carries the source needed to build the pinned commit. Everything else is
either generated locally or belongs to the user, and none of it may enter a
commit:

| Kind | Examples | Where it lives |
|---|---|---|
| Source, tests, docs | `agent/`, `hermes_cli/`, `tools/`, `web/`, `ui-tui/`, `tests/`, `website/` | the checkout, tracked |
| Pins and build inputs | `pyproject.toml`, `uv.lock`, `pm/lock.json`, `scripts/build/` | the checkout, tracked |
| Dependencies | `node_modules/`, `.venv/`, the tool store, PM environments | outside git; home or `HERMES_RUNTIME_DIR` |
| User config and secrets | `config.yaml`, `.env`, `auth.json`, `profiles/*/.env` | `HERMES_HOME`, mode 0600 |
| Transcripts and memory | `state.db` (+ `-wal`, `-shm`), `sessions/`, `logs/`, `memories/` | `HERMES_HOME` |
| Caches | `cache/`, `browser_profiles/`, `__pycache__/`, the uv cache | `HERMES_HOME` or the tool store |
| Generated artifacts | `ui-tui/dist/`, `hermes_cli/web_dist/`, `hermes-build.json`, `install-stamp.json`, `.hermes/bin/*` | the checkout, gitignored |
| Install state | `.hermes-bootstrap-complete`, `installs/<key>/`, `state-snapshots/`, `gateway.pid`, `gateway_state.json` | the checkout root or `HERMES_HOME` |
| Backups | wrapper copies, `*.patch`, `*.tgz`, `*.zip`, `backups/` | a private directory outside both |

The checkout's `.gitignore` lists most generated paths; this table is the reason
behind that list. Three consequences matter during an installation:

- `git status --short` empty is the boundary check. A change in a generated
  path means either the file is not ignored (fix `.gitignore` before committing)
  or it was written in the wrong place.
- `git clean -xdf` in an installation deletes the built frontends, the
  launchers, the install stamp and local install state. Never run it there.
  `git add -A` from a home directory is how `.env` and transcripts end up in a
  commit; stage files explicitly, and check `git diff --staged --stat` first.
- Backups go outside the checkout and outside the public paths. A wrapper copy
  in the checkout dirties it; a backup zip in the repo can be committed by
  accident; a backup inside `HERMES_HOME/backups/` is skipped by `hermes backup`
  and dies with the home.

## Canonical installer

`scripts/install.sh` is the supported source installer. It clones, pins, hands
the checkout to PM, and runs the same completion an update runs:

```bash
scripts/install.sh \
  --dir /opt/hermes \
  --branch main \
  --commit 7eddfb2cebeb4133a3f8173c95517f511a681592 \
  --hermes-home /var/lib/hermes \
  --non-interactive
```

`--commit` detaches `HEAD` at that commit; `--dir` and `--hermes-home` keep the
install and its data away from any other checkout. The `complete` stage records
the pin in `.hermes-bootstrap-complete` (`pinnedCommit`, `pinnedBranch`). The
pin must be an ancestor of the installed branch on the remote:

```text
✗ commit <sha> is not on branch <branch>
```

is what a commit outside `origin/$BRANCH` produces (`stage_repository` runs
`git merge-base --is-ancestor` before publishing). When the branch tip and the
pin differ, the branch keeps its tip and only `HEAD` detaches.

### Version provenance

`hermes --version`, the install stamp and `/api/status` derive a source
checkout's version from git: the newest stable `vX.Y.Z` release tag merged into
`HEAD`, plus the number of commits since it (`1.0.0+124`). A clone creates only
the tags its remote advertises, so a fork that publishes no releases cannot name
the releases its history contains — a `v1.0.0` checkout read as the fork's last
tag (`0.23.3+9805`). The `repository` stage supplies the missing tags for a
GitHub checkout whose origin is not the official repository, reading them from
the checkout's `upstream` remote when it has one and otherwise from
`https://github.com/NousResearch/hermes-agent.git`:

- **Fork identity first.** The checkout's own release tags are synced before any
  upstream tag is read. A tag name has one authority: upstream's copy of a name
  the fork publishes is never imported, and a tag an earlier run copied from
  upstream is replaced when the fork publishes that name itself. An upstream
  release that a fork release already descends from does not name the checkout
  either — the fork's newer release wins.
- **Create-only otherwise.** A tag the checkout already carries never moves
  unless the checkout's own repository is republishing that name.
- **Bounded.** Only tags whose commits the checkout already has are fetched, so
  the step adds refs, not history. The network reads are bounded too: an HTTP
  transfer that stalls below 1 byte/s for 10 seconds, or an ssh handshake that
  does not complete in 10, fails to the warning below instead of holding the
  install open.
- **Best effort.** An unreachable release source logs a warning (with credentials
  in the URL redacted) and leaves the checkout's own tags; the install still
  completes.
- **Read, never published.** The tags are fetched into the checkout. Nothing is
  pushed to the fork, and `install-stamp.json` is still written from `git` by
  the completion, never by hand.

A checkout from another host (an internal mirror, a local path) gets the same
provenance when it names an `upstream` remote pointing at the repository that
publishes the releases; without one it keeps its own tags.


`--stage NAME` runs one stage on its own, which is how a caller that already has
a checkout uses the installer:

| Stage | Runs |
|---|---|
| `repository` | clone or fetch, stash local work, checkout/pin, supply release tags |
| `python-deps` | bootstrap `uv` + Python, then `python -m pm.cli install` |
| `products` | `python -I -B -X utf8 hermes_cli/source_completion.py --source <dir>`, then appends the PATH line to your shell rc files |

`products` is the only stage that touches shell configuration, and it does so
after the completion has already published the launchers. For an isolated
installation (a candidate, a second install, CI) call the completion directly
instead; it is the same function, without the shell wiring.

## Isolated install from an exact commit

This is the stage-level recipe, and it is what the installer's stages do:

```bash
git clone --filter=blob:none --branch <branch> <repo> <dir>
git -C <dir> checkout --detach <commit>

export HERMES_HOME=<data dir>
export HERMES_RUNTIME_DIR=$HERMES_HOME/tools

# stage python-deps, once a bootstrap interpreter exists:
python -m pm.cli install --without chromium --without cua-driver

# stage products:
python -I -B -X utf8 hermes_cli/source_completion.py --source <dir>
```

`pm.cli install` provisions the pinned tools and syncs the `all` extra into this
install's environment. `--without chromium` and `--without cua-driver` record the
opt-out in that data root and skip the two optional defaults (the browser bundle
is large and is installed on first use anyway). Omit them for a full install.

The completion publishes `.hermes/bin/hermes*`, builds the TUI and the dashboard
when their input receipts are stale, runs the post-build maintenance (bundled
skills, config migration, default plugins), and writes `install-stamp.json` last.
It re-executes itself on PM's selected interpreter, so run it with any Python
that can import `pm` from the checkout — the installer's bootstrap interpreter
qualifies.

Build products are receipt-based: `ui-tui/dist/hermes-build.json` and
`hermes_cli/web_dist/hermes-build.json` record the hashes of every source input.
A later commit that touches no build input (documentation, tests, Python-only
files) reuses the existing bundles and only rewrites `install-stamp.json`; that
is expected, and the version still reports the new commit.

## Separate homes

`HERMES_HOME` selects the data home. A home is the unit of identity, locking and
backup, and it owns everything a checkout must not:

| In the home | What it is |
|---|---|
| `config.yaml`, `.env`, `auth.json` | settings and secrets, mode 0600 |
| `state.db` (+ `-wal`, `-shm`), `sessions/` | every conversation, one SQLite store |
| `skills/`, `memories/`, `cron/`, `plugins/` | user and agent state |
| `logs/`, `cache/`, `browser_profiles/` | diagnostics and regenerable caches |
| `installs/<install_key>/environments/<generation>/` | the Python environment selected for this checkout |
| `tools/` | the tool store, unless `HERMES_RUNTIME_DIR` names another one |
| `gateway.pid`, `gateway_state.json`, `gateway.lock` | which gateway serves this home |
| `backups/`, `state-snapshots/` | copies the tools make for this home |

A source checkout has one **owning home**: the home whose completion wrote its
launchers and install stamp. Its install state lives at
`<home>/installs/<install_key>/` (facts, environments, locks), and the generated
launcher in the checkout execs that home's store Python. The supported layout
puts the checkout inside the home — `<home>/hermes-agent` is the installer's
default `--dir` — so the home, its tools and its checkout move together. An
external checkout such as `/opt/hermes` works too, but then every launch must
name the same `HERMES_HOME` (in the wrapper or the environment); otherwise the
launcher resolves the platform default home, finds no install state for this
checkout, and has no dependency environment to start it on.

A fresh home is not yet a home: it has no environment, no config and no gateway
state. Create it owner-only and provision it as part of installing its checkout:

```bash
install -d -m 700 /srv/hermes-data

scripts/install.sh \
  --dir /srv/hermes-data/hermes-agent \
  --branch main \
  --commit <sha> \
  --hermes-home /srv/hermes-data \
  --non-interactive
```

The [isolated install](#isolated-install-from-an-exact-commit) stages do the
same thing by hand with `HERMES_HOME` exported: `python-deps` builds the tools
and the dependency environment under that home, `config` creates the placeholder
files, the completion publishes the launchers and writes the stamp, and
`hermes setup` replaces the placeholders. Provision before the first command:
a bare directory has no environment to start the checkout on, so application
code cannot run in it until provisioning has created one. Nothing in a fresh
home is migrated before that point.

Launching an existing checkout under a second home (a test home, a per-task
home) is a **borrowing** launch: PM syncs that home its own dependency
environment on first launch, while the checkout's launchers, builds and stamp
stay the owner's. That is supported for tests and temporary work; it is not a
second installation, and the two homes still share no config, sessions, secrets,
schedules or gateway.

Do not copy another home's `installs/` directory, and do not symlink
`config.yaml`, `.env` or `state.db` between homes: each home is a separate
database, secret set and gateway ownership record. A home opened only for a test
or a candidate is still a home — give it a scratch directory, provision it, and
delete the whole directory when done.

## Launcher wrappers

The user-facing commands are thin shell wrappers. They are not generated by the
installation; they are the one place that names which installation and which
data home a command uses, so they outlive every switch and must be preserved.
The host this page was validated on carries exactly three:

```sh
# /home/yananlong/.local/bin/hermes
#!/bin/sh
# The system tcmalloc preload can crash this Python runtime on shutdown.
case "${LD_PRELOAD-}" in
  /usr/lib/x86_64-linux-gnu/libtcmalloc.so.4) unset LD_PRELOAD ;;
esac
HERMES_NODE=${HERMES_NODE:-/home/yananlong/.hermes/tools/node-26.12.1-linux-x64/bin/node}
export HERMES_NODE
exec /home/apps/hermes-v1/.hermes/bin/hermes "$@"
```

```sh
# /home/yananlong/.local/bin/hermes-acp
#!/bin/sh
# The system tcmalloc preload can crash this Python runtime on shutdown.
case "${LD_PRELOAD-}" in
  /usr/lib/x86_64-linux-gnu/libtcmalloc.so.4) unset LD_PRELOAD ;;
esac
HERMES_NODE=${HERMES_NODE:-/home/yananlong/.hermes/tools/node-26.12.1-linux-x64/bin/node}
export HERMES_NODE
exec /home/apps/hermes-v1/.hermes/bin/hermes-acp "$@"
```

```sh
# /home/yananlong/.local/bin/hermes-agent
#!/bin/sh
exec /home/yananlong/.local/bin/hermes --run-module run_agent "$@"
```

Each line is load-bearing:

- `exec … "$@"` replaces the shell with the real process, so signals and the
  exit status reach it and every argument (including empty ones) is passed
  through unchanged.
- The `LD_PRELOAD` case unsets the system tcmalloc preload **only** when it is
  exactly `/usr/lib/x86_64-linux-gnu/libtcmalloc.so.4`; that preload crashes the
  managed Python runtime on shutdown. Any other preload is left for the caller.
  Keep the block in both wrappers that start Python (`hermes`, `hermes-acp`).
- `HERMES_NODE` defaults to the Node in the tool store the home's TUI was built
  against and is exported for it. An explicit value from the caller wins; keep
  the default even after a switch, and change it only when the home's tool store
  moved.
- `hermes-agent` delegates to `hermes --run-module run_agent` rather than to the
  installation's launcher. That is deliberate: one file names the installation,
  and `hermes-agent` inherits the `LD_PRELOAD` fix, `HERMES_NODE` and the home
  selection. Keep the delegation; pointing it directly at
  `.hermes/bin/hermes` would require duplicating both workarounds.
- None of the wrappers pins `HERMES_HOME` today: the generated launcher uses
  `HERMES_HOME` from the environment and otherwise the platform default. To bind
  a home explicitly, add `HERMES_HOME=${HERMES_HOME:-<home>}` and export it
  beside `HERMES_NODE` — but remember that an inherited `HERMES_HOME` wins over
  the default, so check `echo "$HERMES_HOME"` in the shell that launches it.

A switch changes the `exec` target of `hermes` and `hermes-acp` and nothing
else; `hermes-agent` needs no edit. Save the current files with `cp -p`, write
the replacements to a temporary name beside them (`.hermes.new`), `chmod 755`
and `mv` into place, then `hash -r` in an open shell. Keep all three names: the
CLI, ACP editors and the agent module entry point each resolve a different one.

## Sealed alternative

`hermes pm bundle --out <dir> --ref <commit>` stages a self-contained payload: a
source snapshot without `.git`, the pinned tool store, a sealed Python
environment, the TUI/web/webapp products, launchers and `manifest.json`. It is
the distribution shape used by desktop bundles, Docker and Nix, and it updates
through the channel updater rather than git. Use it when the installation must
be immutable or relocatable; use a git checkout when `hermes update` should
follow a branch.

## Verifying an installation

```bash
<dir>/.hermes/bin/hermes --version
cat <dir>/install-stamp.json
```

`--version` must print the commit with no `.dirty` suffix, and the stamp must
name the same commit with `"dirty": false`. `baseVersion` must be the newest
stable release merged into `HEAD` (`git -C <dir> tag --merged HEAD --list
'v[0-9]*'` lists the candidates), with `distance` the commits since it. A
fork or mirror that publishes its own tags reports those; see
[Version provenance](#version-provenance). Then exercise the surfaces that were
built:

```bash
# TUI bundle loads (needs a terminal; exits on Ctrl+C)
HERMES_HOME=<data dir> <dir>/.hermes/bin/hermes --tui

# Gateway: serves /api/status and the built dashboard
HERMES_HOME=<data dir> <dir>/.hermes/bin/hermes gateway run --quiet &
curl -sS http://127.0.0.1:<port>/api/status
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:<port>/assets/<hashed>.js
HERMES_HOME=<data dir> <dir>/.hermes/bin/hermes gateway stop
```

The gateway binds an ephemeral loopback port; `ss -lntp | grep <pid>` names it,
and the `gateway_state.json` in the data root records that pid, the home and the
`code_sha` of the checkout it is serving. `GET /` returns the dashboard
`index.html` with one injected `window.__HERMES_*` bootstrap script, so compare
the rest of the file with `hermes_cli/web_dist/index.html` and fetch one hashed
asset to prove the built bundle is what is served.

A source installation does not build the desktop app. `--stage desktop` /
`--include-desktop` does, and needs Electron's native toolchain (see the
[desktop build guide](https://github.com/NousResearch/hermes-agent/blob/main/apps/desktop/BUILDING.md)).

## Backing up before a switch

A switch is reversible only if the state that existed before it survives
independently of both checkouts. Take three things into a private directory,
with `umask 077` set first.

**Home state.** `hermes backup` snapshots `state.db` through SQLite's backup API
(consistent while a gateway is writing), includes the config, `.env`, `auth.json`
and sessions, and excludes `installs/`, `backups/` and caches:

```bash
umask 077
install -d -m 700 /srv/hermes-backups/pre-switch
HERMES_HOME=<home> hermes \
  backup -o /srv/hermes-backups/pre-switch/home-$(date -u +%Y%m%dT%H%M%SZ).zip
```

The archive contains credentials and transcripts: keep it owner-only, never in
a checkout or a git repository. `hermes backup --quick` writes a state-only
snapshot (config, `state.db`, `.env`, auth, cron) into
`<home>/state-snapshots/` — useful for frequent snapshots, but copy it out if
the home itself may be lost.

**Source work in the current checkout.** `git status --porcelain` lists names,
not content: it collapses an untracked directory to `?? pkg/`, and an untracked
file deleted before the snapshot is not in the list at all. Capture the tracked
diff and the actual bytes of every untracked file:

```bash
git -C <current> diff --binary > /srv/hermes-backups/pre-switch/source-tracked.patch
git -C <current> ls-files --others --exclude-standard -z \
  | tar -C <current> --null -T - -czf /srv/hermes-backups/pre-switch/source-untracked.tgz
git -C <current> rev-parse HEAD > /srv/hermes-backups/pre-switch/commit.txt
cp -p <current>/install-stamp.json /srv/hermes-backups/pre-switch/
```

`--binary` keeps binary tracked changes; `git ls-files --others` emits one path
per file, so the tar holds every untracked file, not just a directory entry.
Verify before relying on it: `tar -tzf` must list the files, and
`git apply --check` on a clean clone of the same commit must accept the patch.
Extracting the tar into a scratch directory and comparing hashes proves the
content survived.

**Wrapper copies.** Save all three wrappers with their modes and timestamps:

```bash
cp -p ~/.local/bin/hermes ~/.local/bin/hermes-acp ~/.local/bin/hermes-agent \
  /srv/hermes-backups/pre-switch/
sha256sum /srv/hermes-backups/pre-switch/hermes*
```

The copies are the rollback artifact. Take the backup before the new
installation's completion runs, because that is the step that migrates config
and syncs profiles.

## Restarting a gateway on a shared host

A gateway is a process bound to one checkout and one data home. Before
restarting any gateway, prove all of the following:

```bash
ps -o pid=,lstart=,cmd= -p <pid>
readlink /proc/<pid>/cwd
tr '\0' '\n' < /proc/<pid>/environ | grep -E '^(HERMES_HOME|HERMES_PROFILE)='
ss -lntp | grep 'pid=<pid>'
cat <home>/gateway_state.json    # pid, hermes_home, gateway_state, code_sha
```

`gateway_state.json` records the `pid`, the `hermes_home` it serves and the
`code_sha` of the checkout it is running; `cwd` and the process environment say
which tree launched it. `hermes gateway status` with the same `HERMES_HOME`
reports the same binding. Then:

- Restart only a gateway whose `cwd` and `HERMES_HOME` are the installation and
  home you are switching. A gateway in another home is not yours: it has its own
  conversations, schedules and credentials, and its owner restarts it.
- Stop it through the tool, not with a signal: `HERMES_HOME=<home> hermes gateway
  stop` (`-p <profile>` for a named profile). The command proves ownership from
  the home's pid record and the process environment and refuses a pid it cannot
  prove belongs to that home; `kill`/`pkill` bypass that proof and must never be
  used for a gateway.
- Stop before swapping the wrapper. A running process keeps serving the code it
  started with until it exits; only a process started afterwards uses the new
  wrapper. If the gateway is service-managed, restart it through the service so
  the supervisor does not race you.
- After the switch, start one gateway for that home and confirm
  `gateway_state.json` and `/api/status` name the new `code_sha` and the expected
  home.
- Two gateways on one host are normal; a switch of one home is not a reason to
  restart the other.

The host this page was validated on runs exactly two, and their identity was
read with the commands above:

| PID | `cwd` | `HERMES_HOME` | port | `code_sha` |
|---|---|---|---|---|
| 2482596 | `/home/apps/hermes-v1` | `/home/yananlong/.hermes` | 9120 | `02e47430d2f7` |
| 2499172 | `/home/apps/hermes-agent` | `/home/apps/.hermes` | 9119 | `3b4215785882` |

The first hosts the agent session that performs a migration: restarting it ends
that session, so a migration leaves it to its own lifecycle and restarts only
its replacement from the new installation. The second belongs to another
installation and is not touched.

## Rolling back

A switch changes three layers, and restoring one does not undo the others:

| Layer | What the switch changes | How to roll it back |
|---|---|---|
| Wrappers | `hermes`, `hermes-acp` exec targets | restore the `cp -p` copies atomically |
| Processes | gateway, TUI, desktop and cron still run the code they started with; a restarted gateway runs the new code | stop the new gateway, start the old one |
| State | source completion migrates `config.yaml`, syncs profiles, seeds plugins/skills, and the first run of new code may migrate `state.db`; install state is written under the new home | keep additive changes; merge config only where a value must revert; never restore `state.db` over newer conversations |

Wrappers alone are not a rollback: after a completion, the home can carry a
migrated config, newly seeded profile skills and `.env` placeholders, a newer
`state.db` schema, and new install state. The old checkout, its `.venv` and its
generated launchers were never modified, so they need no repair — but the state
does need a decision.

**Roll back the code; keep the state.** The live home is the only authoritative
copy of the conversations and settings created after the switch. Replace
wrappers and processes, merge a config value only when it must revert, and do
not put an older `state.db` over a newer one.

**Steps.**

1. Note the current state: `sha256sum` the three wrappers, `HERMES_HOME=<home>
   hermes gateway status`, and the home's `gateway_state.json`. Save the current
   wrapper files beside the pre-switch copies if they are not byte-identical to
   what you installed; do not overwrite an edit you cannot explain.
2. Stop the gateway for that home with `HERMES_HOME=<home> hermes gateway stop`.
   Do not stop or signal a gateway in another home.
3. Restore `hermes` and `hermes-acp` from the pre-switch copies: write to a
   temporary name beside them, `chmod 755`, `mv` into place. `hermes-agent` is
   unchanged because it delegates to `hermes`.
4. `hash -r` (or open a new shell), then `<wrapper> --version`: it must print the
   old commit and `Install directory: <old checkout>`, with no `.dirty` if the
   old checkout was clean. Restore the old gateway and confirm its `code_sha`
   and home in `gateway_state.json`, then open one conversation to prove the
   session store is readable. TUI, Desktop and cron processes keep the code they
   started with; close and reopen them after the wrapper is back — a dashboard
   tab also holds its old bundle until reloaded.
5. **Config:** compare the current `config.yaml` with the pre-switch backup
   (`diff -u`). Keep the current file unless a value must change; then copy that
   value back, or remove a newly added key, rather than replacing the whole file
   — the user may have edited settings after the switch. An old release reads a
   newer config without rewriting it: a migration attempt reports the newer
   stamp and leaves the file alone, and defaults merge at read time.
   Point-in-time copies also exist under `backups/config/` as
   `config.yaml.good.<stamp>`.
6. **Profiles and plugins:** the completion seeds or updates bundled skills,
   backfills an empty `.env` into profiles that lack one, and installs catalog
   plugins marked `default: true`. It skips user-modified skills and never
   overwrites an existing `.env`, so these changes are additive and safe for the
   old code; leave them. If a newly installed default plugin cannot load under
   the old code, disable it with `hermes plugins disable <name>` rather than
   deleting a plugin the user wrote.
7. **Sessions:** do not restore the pre-switch `state.db`. The live store is the
   only copy of every conversation created after the switch, including the ones
   in this migration; the older release opens the existing database and leaves
   its newer schema stamp alone. Restore `state.db` only if the store itself is
   damaged: stop every process using the home first, try `hermes sessions
   recover` / `hermes doctor`, and only then restore the backup, accepting that
   conversations created after it are gone.
8. **Install state:** the old checkout, its stamp and its environment are
   untouched. The new checkout, its stamp and `installs/<new key>/` can stay:
   they cost disk and are the switch-back target if the new code is fixed. Once
   you no longer need them, delete the new checkout and run
   `HERMES_HOME=<home> hermes pm gc` to reclaim its environment.

**If the old checkout itself is lost**, rebuild it from the backup: clone the
repository, check out the commit in `commit.txt`, `git apply --binary
source-tracked.patch`, extract `source-untracked.tgz` over the same tree, then
run `python-deps` and the completion with the old home. That reproduces the
dirty tree's content — tracked edits and the real bytes of every untracked file
— although not its reflog or stash. Without the untracked tar, that work cannot
be recovered from the names alone.

## Keeping development separate

- Give development its own checkout and its own `HERMES_HOME`; run it with
  `source ./activate` or `scripts/run-in-hermes-env`, never through the
  installation's launcher.
- Never edit files in an installation checkout. Local changes make the version
  `dirty`, make `hermes update` stash work it did not create, and let a running
  gateway serve code nobody reviewed.
- Point the user-facing command at the installation's launcher
  (`<dir>/.hermes/bin/hermes`) through a thin wrapper that sets `HERMES_HOME`
  and `HERMES_NODE`; the launcher itself bakes the checkout and tool-store paths.
- Use `git worktree` for parallel work on one repository, and `hermes pm bundle`
  when you need a build artifact that cannot drift with the checkout.

## Measured cost

A Linux x64 installation built this way (TUI + dashboard, `all` extra):

| Piece | Size |
|---|---|
| Tool store (Python 3.14, Node, npm, pnpm, uv, ripgrep, ffmpeg, Chromium, cua-driver) | ~1.5 GB |
| Python environment (`all` extra, ~240 distributions) | ~470 MB |
| `node_modules` (root + TUI + web workspaces) | ~450 MB |
| Checkout with built frontends (no `.git`, no `node_modules`) | ~470 MB |
| `.git` | depends on the clone; a blobless clone of this repository measured 329 MB |

The Python environment and the tool store live outside the checkout, so deleting
a checkout does not orphan them; `hermes pm gc` reclaims the state of checkouts
that no longer exist.
