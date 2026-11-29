import importlib.util
import io
import json
import os
import pathlib
import stat
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout


SPEC = importlib.util.spec_from_file_location(
    "sentinel_digest", pathlib.Path(__file__).parents[1] / "bin/sentinel-digest.py"
)
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)


class SentinelDigestTests(unittest.TestCase):
    def test_sanitized_child_env_strips_tokens_and_proxies(self):
        dirty = {
            "HOME": "/tmp/home",
            "PATH": "/usr/bin:/bin",
            "TZ": "UTC",
            "CLOUDFLARE_API_TOKEN": "cf-secret",
            "AWS_SECRET_ACCESS_KEY": "aws-secret",
            "ANTHROPIC_API_KEY": "ant-secret",
            "BETFAIR_APP_KEY": "bf-secret",
            "HTTP_PROXY": "http://127.0.0.1:8080",
            "HTTPS_PROXY": "http://127.0.0.1:8080",
            "NODE_OPTIONS": "--require=/tmp/evil.js",
            "BUN_ENV": "custom",
            "GITHUB_TOKEN": "ghp_secret",
        }
        clean = mod.sanitized_child_env(dirty)
        self.assertEqual(clean, {"HOME": "/tmp/home", "PATH": "/usr/bin:/bin", "TZ": "UTC"})

    def test_refuses_symlinks_on_inputs_and_out_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            real_file = root / "real.json"
            real_file.write_text("{}", encoding="utf-8")
            link_file = root / "link.json"
            link_file.symlink_to(real_file)

            with self.assertRaisesRegex(ValueError, "symlink"):
                mod.assert_regular_non_symlink_file(link_file, "--surfaces")

            real_dir = root / "real_out"
            real_dir.mkdir(mode=0o700)
            link_dir = root / "link_out"
            link_dir.symlink_to(real_dir)

            with self.assertRaisesRegex(ValueError, "symlink"):
                mod.prepare_private_out_dir(link_dir)

    def test_refuses_writing_private_digest_inside_git_checkout(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = pathlib.Path(tmp) / "fake-repo"
            (repo / ".git").mkdir(parents=True)
            nested = repo / "private-out"
            with self.assertRaisesRegex(ValueError, "git checkout"):
                mod.prepare_private_out_dir(nested)

    def test_writes_mode_0600_artifacts_into_mode_0700_out_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            bun_stub = root / "bun"
            cli_stub = root / "kingdom-netsec.ts"
            surfaces_stub = root / "surfaces.json"
            for p in (bun_stub, cli_stub, surfaces_stub):
                p.write_text("stub", encoding="utf-8")
            out_dir = root / "sentinel-private"

            calls = []

            def fake_runner(argv, **kwargs):
                calls.append((argv, kwargs["env"]))
                fmt = argv[argv.index("--format") + 1]
                return subprocess.CompletedProcess(
                    argv, 0, stdout=f'{{"format":"{fmt}"}}\n'.encode("utf-8"), stderr=b""
                )

            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = mod.main(
                    [
                        "--bun",
                        str(bun_stub),
                        "--netsec-cli",
                        str(cli_stub),
                        "--surfaces",
                        str(surfaces_stub),
                        "--out-dir",
                        str(out_dir),
                        "--highlights",
                    ],
                    runner=fake_runner,
                )

            self.assertEqual(rc, 0)
            self.assertEqual(len(calls), len(mod.ARTIFACT_FORMATS))
            summary = json.loads(buf.getvalue())
            self.assertTrue(summary["ok"])
            self.assertEqual(summary["authority"], "none")
            self.assertEqual(summary["automatic_action"], "never")
            self.assertEqual(stat.S_IMODE(os.lstat(out_dir).st_mode), 0o700)
            for filename, _ in mod.ARTIFACT_FORMATS:
                p = out_dir / filename
                self.assertTrue(p.is_file())
                self.assertEqual(stat.S_IMODE(os.lstat(p).st_mode), 0o600)

    def test_fails_closed_when_no_estate_source_provided(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            bun_stub = root / "bun"
            cli_stub = root / "kingdom-netsec.ts"
            bun_stub.write_text("stub", encoding="utf-8")
            cli_stub.write_text("stub", encoding="utf-8")
            args = mod.parse_args(["--bun", str(bun_stub), "--netsec-cli", str(cli_stub)])
            with self.assertRaisesRegex(ValueError, "at least one estate input"):
                mod.build_netsec_argv(args, "json")


if __name__ == "__main__":
    unittest.main()
