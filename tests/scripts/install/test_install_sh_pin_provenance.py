"""A pinned install from a fork reports the release its commit descends from.

`scripts/install.sh` clones only the tags its remote advertises, and a fork publishes none of
the upstream releases its history contains. A v1.0.0 checkout was therefore stamped with the
fork's last tag (`0.23.3+9805`). The repository stage now supplies the missing release tags
from the repository that publishes them -- genuine refs, create-only, never pushed -- so
`hermes_cli.version_info` derives the same base and distance an official clone reports.

Each test runs the real `stage_repository` (and `stage_complete`) of install.sh against real
git repositories in `tmp_path`; the GitHub URLs are redirected to local repositories the way
tests/scripts/test_install_sh_stable_default.py redirects the official one.
"""
import json
import os
from pathlib import Path
import shlex
import socket
import subprocess
import sys
import threading

import pytest

pytestmark = pytest.mark.platforms("posix")

ROOT = Path(__file__).resolve().parents[3]
INSTALL_SH = ROOT / "scripts" / "install.sh"
VERIFY_STAMP = ROOT / "scripts" / "verify-bootstrap-version-stamp.py"
OFFICIAL = "https://github.com/NousResearch/hermes-agent.git"
FORK_URL = "https://github.com/example/hermes-agent-fork.git"


def _git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture",
         "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", *args],
        cwd=repo, check=True, capture_output=True, text=True,
    ).stdout.strip()


def _upstream(tmp_path: Path) -> tuple[Path, dict[str, str]]:
    """A repository with a v1.0.0 release and three commits after it."""
    repo = tmp_path / "upstream"
    repo.mkdir()
    _git(repo, "init", "-q", "-b", "main")
    (repo / ".gitignore").write_text("install-stamp.json\n.hermes-bootstrap-complete\n", encoding="utf-8")
    (repo / "README").write_text("release\n", encoding="utf-8")
    _git(repo, "add", ".gitignore", "README")
    _git(repo, "commit", "-qm", "release")
    release = _git(repo, "rev-parse", "HEAD")
    _git(repo, "tag", "-a", "v1.0.0", "-m", "v1.0.0")
    shas = {"release": release}
    for name in ("second", "third", "tip"):
        (repo / "README").write_text(f"{name}\n", encoding="utf-8")
        _git(repo, "commit", "-qam", name)
        shas[name] = _git(repo, "rev-parse", "HEAD")
    return repo, shas


def _fork(tmp_path: Path, upstream: Path, name: str = "fork") -> Path:
    """A fork remote reachable at `name` that carries main but none of upstream's tags."""
    fork = tmp_path / name
    _git(tmp_path, "init", "-q", "--bare", str(fork))
    _git(upstream, "push", "-q", str(fork), "main")
    assert _git(fork, "tag") == ""
    return fork


def _home(tmp_path: Path, upstream: Path, name: str = "home", *, fork: Path | None = None) -> Path:
    """A HOME whose git redirects the GitHub URLs at local repositories (or a dead path)."""
    home = tmp_path / name
    home.mkdir()
    redirects = []
    if fork is not None:
        redirects.append((FORK_URL, f"file://{fork}"))
    target = f"file://{upstream}" if upstream.exists() else "file:///nonexistent-hermes-upstream"
    redirects.append((OFFICIAL, target))
    (home / ".gitconfig").write_text(
        "".join(f'[url "{url}"]\n  insteadOf = {alias}\n' for alias, url in redirects),
        encoding="utf-8",
    )
    return home


def _run(home: Path, repo_url: str, body: str, timeout: int = 120) -> subprocess.CompletedProcess:
    script = f"source {shlex.quote(INSTALL_SH.as_posix())} --manifest\nsleep() {{ :; }}\n{body}\n"
    install = home / "install"
    env = dict(
        os.environ,
        HOME=str(home), HERMES_HOME=str(home / ".hermes"), HERMES_INSTALL_DIR=str(install),
        HERMES_REPO_URL=repo_url, TMPDIR=str(home / "tmp"), GIT_CONFIG_NOSYSTEM="1", NO_COLOR="1",
    )
    env.pop("GIT_DIR", None)
    env.pop("GIT_WORK_TREE", None)
    (home / "tmp").mkdir(exist_ok=True)
    return subprocess.run(["bash", "-c", script], env=env, capture_output=True, text=True,
                          stdin=subprocess.DEVNULL, timeout=timeout, check=False)


def _pin(home: Path, repo_url: str, commit: str, timeout: int = 120) -> subprocess.CompletedProcess:
    return _run(home, repo_url, f"INSTALL_COMMIT={shlex.quote(commit)}\nstage_repository", timeout=timeout)


def _install_dir(home: Path) -> Path:
    return home / "install"


def _version(install: Path):
    from hermes_cli.version_info import _git_version_info

    return _git_version_info(install)


SENTINEL = "FAKE_REVIEW_TOKEN_7f3a"


class _SilentServer:
    """Accepts TCP connections and never answers: a stalled HTTP/ssh remote."""

    def __init__(self):
        self._sock = socket.socket()
        self._sock.bind(("127.0.0.1", 0))
        self._sock.listen(5)
        self._sock.settimeout(0.2)
        self._stopped = threading.Event()
        self._conns: list[socket.socket] = []
        self._thread = threading.Thread(target=self._serve, daemon=True)

    def _serve(self):
        while not self._stopped.is_set():
            try:
                conn, _ = self._sock.accept()
            except TimeoutError:
                continue
            except OSError:
                return
            self._conns.append(conn)

    def __enter__(self):
        self._thread.start()
        return self

    def __exit__(self, *exc):
        self._stopped.set()
        for conn in self._conns:
            conn.close()
        self._sock.close()
        self._thread.join(timeout=5)

    @property
    def url(self) -> str:
        host, port = self._sock.getsockname()
        return f"http://{host}:{port}/upstream.git"


class _DumbHttpServer:
    """Serves a directory holding a bare repository over git's dumb HTTP protocol."""

    def __init__(self, root: Path):
        from functools import partial
        from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

        class _Quiet(SimpleHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

        self._httpd = ThreadingHTTPServer(("127.0.0.1", 0), partial(_Quiet, directory=str(root)))
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)

    def __enter__(self):
        self._thread.start()
        return self

    def __exit__(self, *exc):
        self._httpd.shutdown()
        self._httpd.server_close()
        self._thread.join(timeout=5)

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self._httpd.server_port}"


def test_pinned_fork_install_names_the_release_it_descends_from(tmp_path):
    upstream, shas = _upstream(tmp_path)
    fork = _fork(tmp_path, upstream)
    home = _home(tmp_path, upstream, fork=fork)

    result = _pin(home, FORK_URL, shas["tip"])

    assert result.returncode == 0, result.stdout + result.stderr
    install = _install_dir(home)
    assert _git(install, "rev-parse", "HEAD") == shas["tip"]
    assert _git(install, "rev-parse", "refs/tags/v1.0.0^{commit}") == shas["release"]
    info = _version(install)
    assert (info.base_version, info.distance, info.derived_version, info.display_version) == (
        "1.0.0", 3, f"1.0.0+3.g{shas['tip'][:7]}", "1.0.0+3",
    )
    # The fetch names where the tags came from, and says so in the install log.
    assert "Fetching release tags from" in result.stdout


def test_pinned_fork_rerun_is_idempotent(tmp_path):
    upstream, shas = _upstream(tmp_path)
    fork = _fork(tmp_path, upstream)
    home = _home(tmp_path, upstream, fork=fork)
    assert _pin(home, FORK_URL, shas["tip"]).returncode == 0

    again = _pin(home, FORK_URL, shas["tip"])

    assert again.returncode == 0, again.stdout + again.stderr
    install = _install_dir(home)
    assert "Fetching release tags from" not in again.stdout
    assert _git(install, "rev-parse", "refs/tags/v1.0.0^{commit}") == shas["release"]
    info = _version(install)
    assert (info.base_version, info.distance) == ("1.0.0", 3)
    assert _git(install, "status", "--porcelain") == ""


def test_pinned_install_from_the_official_repository_is_unchanged(tmp_path):
    """The official clone already carries its releases: no second source is read."""
    upstream, shas = _upstream(tmp_path)
    home = _home(tmp_path, upstream)

    result = _pin(home, OFFICIAL, shas["tip"])

    assert result.returncode == 0, result.stdout + result.stderr
    install = _install_dir(home)
    assert "Fetching release tags from" not in result.stdout
    assert _git(install, "rev-parse", "refs/tags/v1.0.0^{commit}") == shas["release"]
    info = _version(install)
    assert (info.base_version, info.distance) == ("1.0.0", 3)


def test_a_release_tag_the_checkout_already_has_never_moves(tmp_path):
    """A fork's own v1.0.0 claim outranks upstream's: existing refs are create-only."""
    upstream, shas = _upstream(tmp_path)
    fork = _fork(tmp_path, upstream)
    _git(fork, "tag", "v1.0.0", shas["third"])
    home = _home(tmp_path, upstream, fork=fork)

    result = _pin(home, FORK_URL, shas["tip"])

    assert result.returncode == 0, result.stdout + result.stderr
    install = _install_dir(home)
    assert _git(install, "rev-parse", "refs/tags/v1.0.0^{commit}") == shas["third"]
    info = _version(install)
    assert (info.base_version, info.distance) == ("1.0.0", 1)


def test_an_unreadable_release_source_keeps_the_pinned_install(tmp_path):
    """Provenance is best effort: no release source leaves the checkout's own (empty) tags."""
    upstream, shas = _upstream(tmp_path)
    fork = _fork(tmp_path, upstream)
    home = _home(tmp_path, tmp_path / "gone", fork=fork)

    result = _pin(home, FORK_URL, shas["tip"])

    assert result.returncode == 0, result.stdout + result.stderr
    install = _install_dir(home)
    assert "could not read release tags" in result.stdout
    assert _git(install, "tag") == ""
    assert _version(install).base_version == "unknown"


def test_a_non_github_checkout_uses_its_upstream_remote(tmp_path):
    """A mirror or local origin names `upstream`; the stage then reads that repository's tags."""
    upstream, shas = _upstream(tmp_path)
    fork = _fork(tmp_path, upstream)
    home = _home(tmp_path, upstream)
    assert _pin(home, str(fork), shas["tip"]).returncode == 0
    install = _install_dir(home)
    assert _git(install, "tag") == ""

    _git(install, "remote", "add", "upstream", str(upstream))
    again = _pin(home, str(fork), shas["tip"])

    assert again.returncode == 0, again.stdout + again.stderr
    assert _git(install, "rev-parse", "refs/tags/v1.0.0^{commit}") == shas["release"]
    assert _version(install).base_version == "1.0.0"


def _served_bare(tmp_path: Path, upstream: Path) -> Path:
    """A bare copy of upstream under a directory a dumb HTTP server can publish."""
    root = tmp_path / "serve"
    root.mkdir()
    _git(tmp_path, "clone", "-q", "--bare", str(upstream), str(root / "repo.git"))
    _git(root / "repo.git", "update-server-info")
    return root


def test_a_fork_release_at_head_outranks_an_upstream_release_on_an_ancestor(tmp_path):
    """The fork's own release names the checkout; an older upstream release must not."""
    upstream, shas = _upstream(tmp_path)
    fork = _fork(tmp_path, upstream)
    _git(fork, "tag", "v0.5.0", shas["third"])
    home = _home(tmp_path, upstream, fork=fork)

    result = _pin(home, FORK_URL, shas["third"])

    assert result.returncode == 0, result.stdout + result.stderr
    install = _install_dir(home)
    assert _git(install, "rev-parse", "refs/tags/v0.5.0^{commit}") == shas["third"]
    assert "v1.0.0" not in _git(install, "tag", "--list").split()
    info = _version(install)
    assert (info.base_version, info.distance, info.display_version) == ("0.5.0", 0, "0.5.0")


def test_a_fork_release_replaces_a_previously_imported_upstream_tag(tmp_path):
    """A tag name has one authority: when the fork publishes v1.0.0, that claim wins."""
    upstream, shas = _upstream(tmp_path)
    fork = _fork(tmp_path, upstream)
    home = _home(tmp_path, upstream, fork=fork)
    assert _pin(home, FORK_URL, shas["tip"]).returncode == 0
    install = _install_dir(home)
    assert _git(install, "rev-parse", "refs/tags/v1.0.0^{commit}") == shas["release"]

    (upstream / "README").write_text("fork v1\n", encoding="utf-8")
    _git(upstream, "commit", "-qam", "fork v1")
    fork_release = _git(upstream, "rev-parse", "HEAD")
    _git(upstream, "push", "-q", str(fork), "main")
    _git(fork, "tag", "v1.0.0", fork_release)

    result = _pin(home, FORK_URL, fork_release)

    assert result.returncode == 0, result.stdout + result.stderr
    assert _git(install, "rev-parse", "refs/tags/v1.0.0^{commit}") == fork_release
    info = _version(install)
    assert (info.base_version, info.distance, info.display_version) == ("1.0.0", 0, "1.0.0")

    again = _pin(home, FORK_URL, fork_release)
    assert again.returncode == 0, again.stdout + again.stderr
    assert "Fetching release tags" not in again.stdout
    assert _git(install, "rev-parse", "refs/tags/v1.0.0^{commit}") == fork_release


def test_release_provenance_warnings_redact_remote_credentials(tmp_path):
    """An authenticated upstream URL never reaches the console or the install log."""
    upstream, shas = _upstream(tmp_path)
    fork = _fork(tmp_path, upstream)
    home = _home(tmp_path, upstream, fork=fork)
    assert _pin(home, FORK_URL, shas["tip"]).returncode == 0
    install = _install_dir(home)
    _git(install, "remote", "add", "upstream",
         f"https://demo-user:{SENTINEL}@127.0.0.1:1/private.git")

    result = _pin(home, FORK_URL, shas["tip"])
    output = result.stdout + result.stderr

    assert result.returncode == 0, output
    assert "could not read release tags" in result.stdout
    assert SENTINEL not in output
    assert "***@" in result.stdout
    log = home / ".hermes" / "logs" / "install.log"
    if log.exists():
        assert SENTINEL not in log.read_text(encoding="utf-8", errors="replace")


def test_fetch_progress_redacts_remote_credentials(tmp_path):
    """The progress label for the provenance fetch names the remote without its userinfo."""
    upstream, shas = _upstream(tmp_path)
    fork = _fork(tmp_path, upstream)
    home = _home(tmp_path, upstream, fork=fork)
    assert _pin(home, FORK_URL, shas["tip"]).returncode == 0
    install = _install_dir(home)
    served = _served_bare(tmp_path, upstream)
    with _DumbHttpServer(served) as server:
        credential_url = server.base_url.replace("http://", f"http://demo-user:{SENTINEL}@") + "/repo.git"
        _git(install, "remote", "add", "upstream", credential_url)
        _git(install, "tag", "-d", "v1.0.0")  # give the provenance fetch work to report
        result = _pin(home, FORK_URL, shas["tip"], timeout=60)

    output = result.stdout + result.stderr
    assert result.returncode == 0, output
    assert "Fetching release tags from" in result.stdout
    assert SENTINEL not in output
    assert "***@" in result.stdout
    assert _git(install, "rev-parse", "refs/tags/v1.0.0^{commit}") == shas["release"]


def test_clone_progress_redacts_origin_credentials(tmp_path):
    """The clone progress line names an authenticated HERMES_REPO_URL without its userinfo."""
    upstream, shas = _upstream(tmp_path)
    fork = _fork(tmp_path, upstream)
    home = tmp_path / "home"
    home.mkdir()
    alias = f"https://demo-user:{SENTINEL}@github.com/example/private-fork.git"
    (home / ".gitconfig").write_text(
        f'[url "file://{fork}"]\n  insteadOf = {alias}\n'
        f'[url "file://{upstream}"]\n  insteadOf = {OFFICIAL}\n',
        encoding="utf-8",
    )

    result = _pin(home, alias, shas["tip"])
    output = result.stdout + result.stderr

    assert result.returncode == 0, output
    assert "Cloning" in result.stdout
    assert SENTINEL not in output
    assert "***@" in result.stdout


def test_a_silent_upstream_cannot_hold_the_repository_stage_open(tmp_path):
    """A release source that accepts the connection and never answers is given up on."""
    upstream, shas = _upstream(tmp_path)
    fork = _fork(tmp_path, upstream)
    home = _home(tmp_path, upstream, fork=fork)
    assert _pin(home, FORK_URL, shas["tip"]).returncode == 0
    install = _install_dir(home)

    with _SilentServer() as silent:
        _git(install, "remote", "add", "upstream", silent.url)
        result = _pin(home, FORK_URL, shas["tip"], timeout=45)

    assert result.returncode == 0, result.stdout + result.stderr
    assert "could not read release tags" in result.stdout
    assert _version(install).base_version == "1.0.0"


def test_stamp_receipt_and_reported_version_agree(tmp_path):
    upstream, shas = _upstream(tmp_path)
    fork = _fork(tmp_path, upstream)
    home = _home(tmp_path, upstream, fork=fork)
    assert _pin(home, FORK_URL, shas["tip"]).returncode == 0
    install = _install_dir(home)

    from hermes_cli.source_stamp import write_source_stamp

    stamp = write_source_stamp(install)
    assert stamp is not None
    completed = _run(home, FORK_URL, f"INSTALL_COMMIT={shlex.quote(shas['tip'])}\nstage_complete")
    assert completed.returncode == 0, completed.stdout + completed.stderr

    receipt = json.loads((install / ".hermes-bootstrap-complete").read_text(encoding="utf-8-sig"))
    stored = json.loads((install / "install-stamp.json").read_text(encoding="utf-8-sig"))
    info = _version(install)
    assert stored == stamp
    assert receipt["pinnedCommit"] == stamp["commit"] == info.commit
    assert stamp["baseVersion"] == info.base_version == "1.0.0"
    assert stamp["distance"] == info.distance == 3
    assert stamp["displayVersion"] == info.derived_version == f"1.0.0+3.g{shas['tip'][:7]}"
    assert info.display_version == "1.0.0+3"

    verified = subprocess.run(
        [sys.executable, str(VERIFY_STAMP), "--stamp", str(install / ".hermes-bootstrap-complete"),
         "--repo", str(install)],
        capture_output=True, text=True, check=False,
    )
    assert verified.returncode == 0, verified.stdout + verified.stderr