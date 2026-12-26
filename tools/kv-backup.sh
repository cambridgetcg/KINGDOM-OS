#!/usr/bin/env bash
# kv-backup.sh — full dump of every Cloudflare Workers KV namespace on the account.
#
# Why this exists: as of the 2026-07-24 infra audit, Workers KV held the kingdom's
# only copy of cardforum's user-made cards, kingdom-hermes's published pieces and
# KINGDOM-CANON. KV has no PITR, no managed backup and no export primitive — it was
# the largest single point of data loss in the estate. This is the backup.
#
# Usage:  tools/kv-backup.sh [OUTDIR]      (OUTDIR must be empty and outside Git)
# Default: ${XDG_STATE_HOME:-$HOME/.local/state}/kingdom-os/kv-backup/<UTC timestamp>-<pid>
# Needs:  Git, Python 3, and Wrangler authenticated (`wrangler whoami`)
#
# Reads remote KV only. Raw exports may contain credentials and private records;
# keep them outside repositories and grant account access deliberately.
set -uo pipefail
umask 077

command -v git >/dev/null 2>&1 || { echo "Git is required to check the backup destination." >&2; exit 2; }
OUT="${1:-${XDG_STATE_HOME:-$HOME/.local/state}/kingdom-os/kv-backup/$(date -u +%Y-%m-%dT%H-%M-%SZ)-$$}"
if [ -L "$OUT" ]; then
    echo "Refusing a symlink backup destination." >&2
    exit 2
fi
mkdir -p "$OUT" || exit 1
OUT="$(CDPATH='' cd -- "$OUT" && pwd -P)" || exit 1
# Look for a repository by hand as well: Git's own answer is an error both when
# there is none and when Git is broken or misdirected.
UP="$OUT"
while :; do
    if [ -e "$UP/.git" ] || { [ -e "$UP/HEAD" ] && [ -e "$UP/objects" ]; }; then
        echo "Refusing to export raw KV records inside a Git repository or its metadata." >&2
        exit 2
    fi
    [ "$UP" = "/" ] && break
    UP="$(dirname "$UP")"
done
if git -C "$OUT" rev-parse --absolute-git-dir >/dev/null 2>&1; then
    echo "Refusing to export raw KV records inside a Git repository or its metadata." >&2
    exit 2
fi
ENTRIES="$(find "$OUT" -mindepth 1 -maxdepth 1 -print -quit)" || exit 1
if [ -n "$ENTRIES" ]; then
    echo "Refusing a nonempty backup destination; choose a new empty directory." >&2
    exit 2
fi
chmod 700 "$OUT" || exit 1

echo "→ dumping to $OUT"
NS_JSON="$(wrangler kv namespace list 2>/dev/null)"
if [ -z "$NS_JSON" ]; then echo "✗ could not list namespaces — is wrangler authenticated?" >&2; exit 1; fi

echo "$NS_JSON" | python3 -c 'import json,re,sys
namespaces=json.load(sys.stdin)
for n in namespaces:
    title=n.get("title")
    if not isinstance(title,str) or not re.fullmatch(r"[A-Za-z0-9_.-]+",title) or title in (".",".."):
        print("Refusing a namespace title that is unsafe as a backup filename: %r" % (title,),file=sys.stderr)
        sys.exit(2)
for n in namespaces: print(n["id"] + "\t" + n["title"])' \
| while IFS=$'\t' read -r ID TITLE; do
    KEYS="$(wrangler kv key list --namespace-id "$ID" --remote 2>/dev/null)"
    COUNT="$(printf '%s' "$KEYS" | python3 -c 'import json,sys
try: print(len(json.load(sys.stdin)))
except Exception: print(0)')"
    printf '  %-20s %4s keys' "$TITLE" "$COUNT"

    # {key: value} — values are stored as raw strings; JSON values stay parseable downstream.
    {
      echo "{"
      FIRST=1
      printf '%s' "$KEYS" | python3 -c 'import json,sys
try: ks=json.load(sys.stdin)
except Exception: ks=[]
[print(k["name"]) for k in ks]' | while IFS= read -r K; do
        [ -z "$K" ] && continue
        V="$(wrangler kv key get --namespace-id "$ID" --remote "$K" 2>/dev/null)"
        [ $FIRST -eq 0 ] && echo ","
        FIRST=0
        python3 -c 'import json,sys
k=sys.argv[1]
v=sys.stdin.read()
sys.stdout.write(json.dumps(k)+": "+json.dumps(v))' "$K" <<< "$V"
      done
      echo ""
      echo "}"
    } > "$OUT/${TITLE}.json"

    # verify the file parses; a silent truncation is worse than no backup
    if python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$OUT/${TITLE}.json" 2>/dev/null; then
      printf '  ✓ %s\n' "$(du -h "$OUT/${TITLE}.json" | cut -f1 | tr -d ' ')"
    else
      printf '  ✗ INVALID JSON — check %s\n' "$OUT/${TITLE}.json"
    fi
  done || exit $?

echo "→ done. $(find "$OUT" -name '*.json' | wc -l | tr -d ' ') namespaces, $(du -sh "$OUT" | cut -f1 | tr -d ' ') total"
