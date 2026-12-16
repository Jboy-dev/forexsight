#!/usr/bin/env bash
# deploy.sh — the ONLY way this site should be deployed.
#
# Stamps a unique build id into service-worker.js first. Without that stamp the
# file's bytes are unchanged, the browser does not install a new worker, and an
# installed phone app keeps serving the old shell from cache however many times
# it is opened. Doing this by hand was unreliable, so it is not done by hand.
set -euo pipefail
cd "$(dirname "$0")/.."

# ── where it goes ──────────────────────────────────────────────────────────
# Since 16 Dec 2026 the live site is forexsight.pages.dev on the owner's
# PERSONAL Cloudflare account (the one that also hosts Cadence). Pinning the
# account here means a cached account id from an old login can never send the
# upload somewhere else — that cache pointed at the university account and
# made every call fail "Authentication error 10000".
export CLOUDFLARE_ACCOUNT_ID=9a9b8083d1bc82a47213b8a9cd7a9a33
PROJECT=forexsight
SITE=https://forexsight.pages.dev

# ── refuse to ship what should not ship (FORCE=1 overrides, and says so) ───
refuse() { if [ "${FORCE:-}" = 1 ]; then echo "  WARNING (FORCE=1): $1"; else echo "  REFUSED: $1"; exit 1; fi; }
# Captured first, then searched. `whoami | grep -q` under pipefail fails on a
# MATCH: grep exits at the first hit, wrangler takes SIGPIPE writing the rest,
# and the pipeline reports failure — it refused the right account on 16 Dec.
WHO="$(npx wrangler whoami 2>&1 || true)"
if ! printf '%s' "$WHO" | grep -q "$CLOUDFLARE_ACCOUNT_ID"; then
  echo "  REFUSED: wrangler is not signed in to the account that owns $PROJECT ($CLOUDFLARE_ACCOUNT_ID)."
  echo "  Run: npx wrangler login   (with the personal account)"
  exit 1
fi
git fetch -q origin main 2>/dev/null || true
[ -z "$(git status --porcelain --untracked-files=no)" ] || refuse "uncommitted changes — the live site would not match git"
[ "$(git rev-list --count origin/main..HEAD 2>/dev/null || echo 0)" = 0 ] || refuse "commits not pushed — the GitHub jobs run origin/main, so the site and the engine would disagree"
echo "  running the regression suite..."
if ! node tools/regression-tests.mjs > /tmp/fs-deploy-suite.log 2>&1; then
  grep -E "FAIL" -A1 /tmp/fs-deploy-suite.log | head -20
  refuse "the regression suite is red"
fi
tail -2 /tmp/fs-deploy-suite.log

BUILD="$(date -u +%Y%m%d-%H%M%S)-$(git rev-parse --short HEAD 2>/dev/null || echo nogit)"

# Whatever happens below — a failed upload, Ctrl-C — the stamped files are put
# back. Before this trap, a failed upload left the stamps in the working tree and
# a re-run then saved the STAMPED copies as the "originals", losing ?v= keys.
restore() {
  python3 -c "
import re
p='service-worker.js'; s=open(p).read()
s=re.sub(r\"const BUILD = '[^']*';\", \"const BUILD = '__BUILD__';\", s, count=1)
open(p,'w').write(s)" || true
  for f in index.html v2/index.html; do
    b="/tmp/fs-deploy-$(echo "$f" | tr / _).orig"
    [ -f "$b" ] && mv "$b" "$f"
  done
  return 0
}
# Copies left by a run that crashed are from an OLDER tree. Restoring them
# would roll index.html back, so they are discarded before anything is stamped,
# and the trap is armed only from here on.
rm -f /tmp/fs-deploy-*.orig
trap restore EXIT

# Restore the placeholder, then stamp, so re-running is always clean.
python3 - "$BUILD" <<'PY'
import re, sys
build = sys.argv[1]
p = 'service-worker.js'
s = open(p).read()
s = re.sub(r"const BUILD = '[^']*';", f"const BUILD = '{build}';", s, count=1)
open(p, 'w').write(s)
print(f'  stamped build {build}')
PY

# Asset URLs carry ?v=N. The service worker gets a fresh cache on every deploy,
# but the BROWSER's own HTTP cache is keyed on the URL, so an unchanged ?v=N can
# still serve yesterday's knowledge.js from disk. Bumping it by hand was going to
# be forgotten, so the build id is stamped in here.
#
# ONLY .js and .css are stamped. The manifest and the icons carry their own
# deliberate key, bumped by hand when the icon actually changes, and that key is
# part of the installed app's identity — rewriting it on every deploy invites iOS
# to treat the home-screen app as a different app. An unkeyed manifest link has
# already killed it once.
#
# The originals are copied aside and restored BYTE FOR BYTE afterwards. An
# earlier version rewrote every ?v= to a single literal on the way back and
# silently flattened manifest.json?v=610 and base.css?v=3 to ?v=8.
for f in index.html v2/index.html; do
  [ -f "$f" ] && cp "$f" "/tmp/fs-deploy-$(echo "$f" | tr / _).orig"
done
python3 - "$BUILD" <<'PY2'
import re, sys
build = sys.argv[1]
n = 0
for p in ('index.html', 'v2/index.html'):
    try: s = open(p).read()
    except FileNotFoundError: continue
    # Only the files whose CONTENT changes per deploy. Matches href/src ending
    # .js or .css immediately before the query, so manifest.json and the pngs
    # are left exactly as they are.
    s2, k = re.subn(r'(\.(?:js|css))\?v=[A-Za-z0-9._-]+', r'\1?v=' + build, s)
    if k: open(p, 'w').write(s2); n += k
print(f'  stamped {n} asset urls')
PY2

echo "  deploying to $PROJECT..."
npx wrangler pages deploy . --project-name="$PROJECT" --branch=main --commit-dirty=true 2>&1 | tail -3
restore
trap - EXIT

# Prove it is live: the build id must be what the site now serves. An upload
# that "succeeded" but is not being served is the failure this catches.
for i in 1 2 3 4 5 6; do
  if curl -fsS "$SITE/service-worker.js?probe=$BUILD" 2>/dev/null | grep -q "$BUILD"; then
    echo "  LIVE: $SITE serves build $BUILD"
    exit 0
  fi
  sleep 5
done
echo "  NOT CONFIRMED: $SITE does not serve build $BUILD after 30 s"
exit 1
