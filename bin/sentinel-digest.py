#!/usr/bin/env python3
"""Run a local, read-only KINGDOM Sentinel digest via @agenttool/kingdom-netsec.

Zero network calls, zero Cloudflare/AWS/Betfair API reads, zero public staging,
and zero automatic remediation (authority=none, automatic_action=never).

Security invariants:
- Refuses symlinks on every explicit input file and on the private output directory.
- Strips credential, API-token, proxy, and runtime-hook environment variables before
  invoking the pinned Bun binary and @agenttool/kingdom-netsec CLI.
- When --out-dir is provided, refuses to write inside a git checkout, creates the
  directory with mode 0700, and writes atomic mode-0600 artifacts:
    digest.json, sentinel.jsonl, sentinel.irc, collab-summary.md,
    data-envelope.json, math-axes.json
"""
import argparse
import json
import os
import pathlib
import stat
import subprocess
import sys
import tempfile

ALLOWED_CHILD_ENV_KEYS = frozenset({
    "HOME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "PATH",
    "TERM",
    "TMPDIR",
    "TZ",
    "USER",
})

FORBIDDEN_ENV_PREFIXES = (
    "CLOUDFLARE_",
    "CF_",
    "AWS_",
    "ANTHROPIC_",
    "OPENAI_",
    "GEMINI_",
    "GITHUB_",
    "GH_",
    "BETFAIR_",
    "BETANGEL_",
    "FLY_",
    "SUPABASE_",
    "VERCEL_",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "NODE_OPTIONS",
    "BUN_",
)

ARTIFACT_FORMATS = (
    ("digest.json", "json"),
    ("sentinel.jsonl", "jsonl"),
    ("sentinel.irc", "irc"),
    ("collab-summary.md", "collab"),
    ("data-envelope.json", "data-envelope"),
    ("math-axes.json", "math-axes"),
)

SINGLE_FORMATS = ("json", "jsonl", "irc", "collab", "data-envelope", "math-axes")


def sanitized_child_env(source_env=None):
    """Return a minimal allowlisted environment stripped of tokens and proxies."""
    src = os.environ if source_env is None else source_env
    clean = {}
    for key in sorted(ALLOWED_CHILD_ENV_KEYS):
        val = src.get(key)
        if val is None:
            continue
        upper = key.upper()
        if any(upper.startswith(p) for p in FORBIDDEN_ENV_PREFIXES):
            continue
        clean[key] = val
    return clean


def assert_regular_non_symlink_file(raw_path, label):
    """Verify an explicit input path exists, is not a symlink, and is a regular file."""
    path = pathlib.Path(raw_path).expanduser()
    try:
        st = os.lstat(path)
    except OSError as exc:
        raise ValueError(f"{label} unreadable ({exc.strerror or exc})") from exc
    if stat.S_ISLNK(st.st_mode):
        raise ValueError(f"{label} must not be a symlink")
    if not stat.S_ISREG(st.st_mode):
        raise ValueError(f"{label} must be a regular file")
    return str(path.resolve())


def is_inside_git_checkout(directory):
    """Return True if directory or any ancestor holds a .git directory or file."""
    cur = pathlib.Path(directory).resolve()
    for candidate in (cur, *cur.parents):
        if (candidate / ".git").exists():
            return True
    return False


def prepare_private_out_dir(raw_dir, *, allow_git_checkout=False):
    """Create or verify a non-symlink mode-0700 private output directory."""
    path = pathlib.Path(raw_dir).expanduser()
    if path.exists() or os.path.lexists(path):
        st = os.lstat(path)
        if stat.S_ISLNK(st.st_mode):
            raise ValueError("--out-dir must not be a symlink")
        if not stat.S_ISDIR(st.st_mode):
            raise ValueError("--out-dir must be a directory")
    else:
        path.mkdir(parents=True, mode=0o700, exist_ok=False)

    os.chmod(path, 0o700)
    resolved = path.resolve()
    if not allow_git_checkout and is_inside_git_checkout(resolved):
        raise ValueError(
            "--out-dir refuses to write private Sentinel digests inside a git checkout"
        )
    return resolved


def write_private_atomic(out_dir, filename, content_bytes):
    """Atomically write a mode-0600 file into out_dir, refusing symlink targets."""
    target = out_dir / filename
    if os.path.lexists(target):
        st = os.lstat(target)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            raise ValueError(f"Refusing to overwrite non-regular target {filename}")

    fd, tmp_name = tempfile.mkstemp(prefix=f".{filename}.", dir=str(out_dir))
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as fh:
            fh.write(content_bytes)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, target)
        os.chmod(target, 0o600)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return target


def build_netsec_argv(args, fmt):
    """Build explicit literal argv for `bun --no-env-file <cli> sentinel-digest`."""
    bun_bin = assert_regular_non_symlink_file(args.bun, "--bun")
    cli_path = assert_regular_non_symlink_file(args.netsec_cli, "--netsec-cli")

    argv = [bun_bin, "--no-env-file", cli_path, "sentinel-digest", "--format", fmt]

    file_flags = (
        ("surfaces", "--surfaces"),
        ("desired", "--desired"),
        ("zone_audit", "--zone-audit"),
        ("retired_ips", "--retired-ips"),
        ("lab_watch", "--lab-watch"),
        ("lab_watch_baseline", "--lab-watch-baseline"),
        ("baseline_tsv", "--baseline-tsv"),
        ("prev_baseline_tsv", "--prev-baseline-tsv"),
        ("router", "--router"),
    )
    has_source = False
    for attr, flag in file_flags:
        val = getattr(args, attr, None)
        if not val:
            continue
        if attr in ("desired", "zone_audit") and "," in val:
            checked = [
                assert_regular_non_symlink_file(part.strip(), flag)
                for part in val.split(",")
                if part.strip()
            ]
            argv.extend([flag, ",".join(checked)])
        else:
            argv.extend([flag, assert_regular_non_symlink_file(val, flag)])
        if attr in ("surfaces", "lab_watch"):
            has_source = True

    if not has_source:
        raise ValueError("Provide at least one estate input: --surfaces and/or --lab-watch")

    if args.run_id:
        argv.extend(["--run-id", args.run_id])
    if args.host_label:
        argv.extend(["--host-label", args.host_label])
    if args.host_role:
        argv.extend(["--host-role", args.host_role])
    if args.highlights:
        argv.append("--highlights")
    return argv


def run_single_format(args, fmt, *, runner=subprocess.run):
    argv = build_netsec_argv(args, fmt)
    env = sanitized_child_env()
    proc = runner(
        argv,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
        check=False,
        timeout=args.timeout,
    )
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"kingdom-netsec exited {proc.returncode}: {err or 'no stderr'}")
    return proc.stdout


def parse_args(argv=None):
    parser = argparse.ArgumentParser(
        description="Local, read-only KINGDOM Sentinel digest wrapper (zero network, mode 0600 outputs)."
    )
    parser.add_argument("--bun", required=True, help="Explicit path to pinned Bun 1.3.5 binary")
    parser.add_argument(
        "--netsec-cli",
        required=True,
        help="Explicit path to packages/kingdom-netsec/bin/kingdom-netsec.ts",
    )
    parser.add_argument("--surfaces", help="Path to cloudflare-surface-observation/1 JSON")
    parser.add_argument("--desired", help="Path(s) (comma-separated) to desired-state JSON")
    parser.add_argument("--zone-audit", help="Path(s) (comma-separated) to zone-audit JSON")
    parser.add_argument("--retired-ips", help="Path to JSON array of retired IP strings")
    parser.add_argument("--lab-watch", help="Path to lab-watch v2 snapshot JSON")
    parser.add_argument("--lab-watch-baseline", help="Path to previous lab-watch v2 baseline JSON")
    parser.add_argument("--baseline-tsv", help="Path to LAN baseline.tsv")
    parser.add_argument("--prev-baseline-tsv", help="Path to previous LAN baseline.tsv")
    parser.add_argument("--router", help="Path to RouterPosture JSON")
    parser.add_argument("--host-label", help="Operator host label (redacted in shared outputs)")
    parser.add_argument(
        "--host-role",
        choices=("trading-vault", "kingdom-compute", "workstation"),
        help="Host role classification",
    )
    parser.add_argument("--run-id", help="Explicit run identifier")
    parser.add_argument("--highlights", action="store_true", help="Include finding highlights in IRCv3 output")
    parser.add_argument(
        "--format",
        choices=SINGLE_FORMATS,
        default="json",
        help="Single output format written to stdout when --out-dir is omitted (default: json)",
    )
    parser.add_argument(
        "--out-dir",
        help="Private mode-0700 directory outside any git checkout to write all mode-0600 digest files",
    )
    parser.add_argument(
        "--timeout",
        type=int,
        default=30,
        help="Per-invocation child timeout in seconds (default: 30)",
    )
    return parser.parse_args(argv)


def main(argv=None, *, runner=subprocess.run):
    args = parse_args(argv)
    if args.out_dir:
        out_dir = prepare_private_out_dir(args.out_dir)
        written = []
        for filename, fmt in ARTIFACT_FORMATS:
            payload = run_single_format(args, fmt, runner=runner)
            write_private_atomic(out_dir, filename, payload)
            written.append({"file": filename, "bytes": len(payload), "mode": "0600"})
        summary = {
            "ok": True,
            "authority": "none",
            "automatic_action": "never",
            "out_dir": str(out_dir),
            "written": written,
        }
        sys.stdout.write(json.dumps(summary, sort_keys=True) + "\n")
        return 0

    payload = run_single_format(args, args.format, runner=runner)
    sys.stdout.buffer.write(payload)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (ValueError, RuntimeError, subprocess.TimeoutExpired) as exc:
        sys.stderr.write(f"sentinel-digest error: {exc}\n")
        raise SystemExit(2)
