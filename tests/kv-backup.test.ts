import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A fake wrangler answers from fixtures, so no test can reach Cloudflare.
const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "tools/kv-backup.sh");
const base = mkdtempSync(join(tmpdir(), "kv-backup-test-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const FAKE = `#!/bin/sh
echo "$*" >> "$CALLS"
case "$*" in
  "kv namespace list") printf '[{"id":"ns1","title":"%s"}]' "$TITLE" ;;
  "kv key list "*) printf '[{"name":"alice"}]' ;;
  "kv key get "*) printf '{"claim_token":"synthetic"}' ;;
  *) exit 9 ;;
esac
`;

let count = 0;
function run(out?: (home: string) => string, title = "AGENTS", extra: Record<string, string> = {}) {
  const home = join(base, `case-${count++}`);
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "wrangler"), FAKE, { mode: 0o755 });
  const calls = join(home, "calls");
  const args = out ? [SCRIPT, out(home)] : [SCRIPT];
  // cwd is this repository: the old default wrote the dump right here.
  const result = spawnSync("bash", args, {
    cwd: ROOT,
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, TITLE: title, CALLS: calls, ...extra },
  });
  return { ...result, home, asked: existsSync(calls) };
}
const mode = (path: string) => statSync(path).mode & 0o777;
const tracked = join(ROOT, "kv-backup");
const snapshots = () => (existsSync(tracked) ? readdirSync(tracked) : []);

test("by default the dump goes to an owner-only folder outside Git", () => {
  const before = snapshots();
  const { status, home } = run();
  expect(status).toBe(0);
  const parent = join(home, ".local/state/kingdom-os/kv-backup");
  const [stamp] = readdirSync(parent);
  const file = join(parent, stamp, "AGENTS.json");
  expect(JSON.parse(readFileSync(file, "utf8")).alice).toContain("claim_token");
  expect(mode(join(parent, stamp))).toBe(0o700);
  expect(mode(file)).toBe(0o600);
  expect(snapshots()).toEqual(before);
});

test("an empty folder that others can open is closed to them first", () => {
  const { status, home } = run((h) => {
    mkdirSync(join(h, "open"), { mode: 0o755 });
    return join(h, "open");
  });
  expect(status).toBe(0);
  expect(mode(join(home, "open"))).toBe(0o700);
});

const refused: [string, (home: string) => string][] = [
  ["a folder inside a Git repository", (home) => {
    spawnSync("git", ["init", "-q", join(home, "repo")]);
    return join(home, "repo/kv-backup/today");
  }],
  ["a folder that already holds something", (home) => {
    mkdirSync(join(home, "used"));
    writeFileSync(join(home, "used/old.json"), "{}");
    return join(home, "used");
  }],
  ["a symlink", (home) => {
    mkdirSync(join(home, "real"));
    symlinkSync(join(home, "real"), join(home, "link"));
    return join(home, "link");
  }],
];
for (const [name, out] of refused) {
  test(`it refuses ${name} before asking Cloudflare anything`, () => {
    const { status, asked } = run(out);
    expect(status).toBe(2);
    expect(asked).toBe(false);
  });
}

test("it still refuses a repository when Git cannot see it", () => {
  const inRepo = (home: string) => {
    spawnSync("git", ["init", "-q", join(home, "repo")]);
    return join(home, "repo/today");
  };
  const { status, asked } = run(inRepo, "AGENTS", { GIT_DIR: "/nonexistent" });
  expect(status).toBe(2);
  expect(asked).toBe(false);
});

test("it refuses a namespace title that would leave the folder", () => {
  const { status, home } = run((h) => join(h, "out"), "../escape");
  expect(status).toBe(2);
  expect(readdirSync(join(home, "out"))).toEqual([]);
  expect(existsSync(join(home, "escape.json"))).toBe(false);
});

test("the GitHub job never runs on a public repository, where artifacts are downloadable", () => {
  const { jobs } = Bun.YAML.parse(readFileSync(join(ROOT, ".github/workflows/kv-backup.yml"), "utf8")) as {
    jobs: Record<string, { if?: string }>;
  };
  expect(Object.values(jobs).map((job) => job.if)).toEqual(["${{ github.event.repository.private }}"]);
});

test("Git ignores new dumps and shows no text diff for tracked ones", () => {
  const git = (...args: string[]) => spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
  expect(git("check-ignore", "--no-index", "-q", "kv-backup/new/AGENTS.json").status).toBe(0);
  expect(git("check-attr", "diff", "kv-backup/new/AGENTS.json").stdout).toContain("diff: unset");
});
