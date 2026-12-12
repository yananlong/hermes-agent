# Installing a pinned source commit

A source checkout can be two different things: a development tree that carries
uncommitted work, or an installation that must correspond to one tested commit.
Mixing them means `hermes --version` reports `dirty`, `hermes update` has local
changes to park, and nobody can tell which code a running gateway is serving.
This page covers building an installation from an exact commit and keeping it
apart from every development worktree.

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
checkouts never share a Python selection. The tool store is shared, and entries
are hash-verified, which is why a second installation on the same machine does
not download Python, Node or ffmpeg again.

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
✗ commit 9d913aad… is not on branch pr/v1-on-main-health
```

is what a commit outside `origin/$BRANCH` produces (`stage_repository` runs
`git merge-base --is-ancestor` before publishing). When the branch tip and the
pin differ, the branch keeps its tip and only `HEAD` detaches.

`--stage NAME` runs one stage on its own, which is how a caller that already has
a checkout uses the installer:

| Stage | Runs |
|---|---|
| `repository` | clone or fetch, stash local work, checkout/pin |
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
name the same commit with `"dirty": false`. Then exercise the surfaces that were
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
and the `gateway_state.json` in the data root records that pid and the
`code_sha` of the checkout it is serving. `GET /` returns the dashboard
`index.html` with one injected `window.__HERMES_*` bootstrap script, so compare
the rest of the file with `hermes_cli/web_dist/index.html` and fetch one hashed
asset to prove the built bundle is what is served.

A source installation does not build the desktop app. `--stage desktop` /
`--include-desktop` does, and needs Electron's native toolchain (see the
[desktop build guide](https://github.com/NousResearch/hermes-agent/blob/main/apps/desktop/BUILDING.md)).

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

A Linux x64 installation built this way (TUI + dashboard, `all` extra, browser
and computer-use defaults skipped):

| Piece | Size |
|---|---|
| Tool store (Python 3.14, Node, npm, pnpm, uv, ripgrep, ffmpeg) | ~1.1 GB |
| Python environment (`all` extra, ~240 distributions) | ~470 MB |
| `node_modules` (root + TUI + web workspaces) | ~450 MB |
| Checkout with built frontends (no `.git`, no `node_modules`) | ~470 MB |
| `.git` | depends on the clone filter; a blobless clone fetches blobs on demand |

The Python environment and the tool store live outside the checkout, so deleting
a checkout does not orphan them; `hermes pm gc` reclaims the state of checkouts
that no longer exist.
