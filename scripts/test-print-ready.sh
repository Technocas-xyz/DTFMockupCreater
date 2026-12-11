#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Print Ready — server test & debug script
#
# Run from the repository folder on the server (where docker-compose.yml is):
#
#   bash scripts/test-print-ready.sh                    # standard checks + smoke test
#   bash scripts/test-print-ready.sh --full             # + full pytest suite in the container
#   bash scripts/test-print-ready.sh --image art.png    # + process one of your own files
#   bash scripts/test-print-ready.sh --session TOKEN    # + test through the PHP API as a user
#   bash scripts/test-print-ready.sh --verbose          # print every step report in full
#
# Options can be combined. Everything is also written to
# print-ready-debug-<date>.log in the current folder: send that file when
# something fails.
#
# The script only reads and tests. It never rebuilds, restarts or deletes
# anything, and test jobs expire on their own after JOB_TTL_HOURS.
# ─────────────────────────────────────────────────────────────────────────────
set -u

FULL=0; VERBOSE=""; IMAGE=""; SESSION=""
APP_URL="${APP_URL:-http://localhost:8095}"
while [ $# -gt 0 ]; do
  case "$1" in
    --full) FULL=1 ;;
    --verbose) VERBOSE="--verbose" ;;
    --image) IMAGE="${2:-}"; shift ;;
    --session) SESSION="${2:-}"; shift ;;
    --app-url) APP_URL="${2:-}"; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1"; exit 2 ;;
  esac
  shift
done

LOG="print-ready-debug-$(date +%Y%m%d-%H%M%S).log"
exec > >(tee -a "$LOG") 2>&1

PASS=0; FAIL=0; WARN=0
FAILED=()
pass() { PASS=$((PASS+1)); echo "  [PASS] $*"; }
fail() { FAIL=$((FAIL+1)); FAILED+=("$*"); echo "  [FAIL] $*"; }
warn() { WARN=$((WARN+1)); echo "  [WARN] $*"; }
section() { echo; echo "══ $*"; }

if docker compose version >/dev/null 2>&1; then DC="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then DC="docker-compose"
else echo "docker compose is not installed"; exit 1; fi

[ -f docker-compose.yml ] || { echo "Run this from the folder that contains docker-compose.yml"; exit 1; }

section "Environment"
echo "  date:       $(date)"
echo "  host:       $(hostname)"
echo "  folder:     $(pwd)"
echo "  git:        $(git rev-parse --abbrev-ref HEAD 2>/dev/null) @ $(git log -1 --format='%h %s' 2>/dev/null)"
echo "  compose:    $($DC version --short 2>/dev/null || $DC version)"
echo "  cpu cores:  $(nproc)"
free -h | sed 's/^/  /'
df -h . | sed 's/^/  /'

section "Containers"
$DC ps 2>&1 | sed 's/^/  /'
APP_ID=$($DC ps -q app 2>/dev/null)
PR_ID=$($DC ps -q print-ready 2>/dev/null)
[ -n "$APP_ID" ] && pass "app container exists" || fail "app container is not running (docker compose up -d --build)"
if [ -z "$PR_ID" ]; then
  fail "print-ready container is not running"
  echo "  → start it:  $DC up -d --build print-ready"
  echo "  → build log: $DC build print-ready"
  echo; echo "══ Stopping: nothing else can be tested without the service."
  exit 1
fi
pass "print-ready container exists"
STATE=$(docker inspect -f '{{.State.Status}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}n/a{{end}} restarts={{.RestartCount}}' "$PR_ID")
echo "  print-ready: $STATE"
case "$STATE" in *healthy*) case "$STATE" in *unhealthy*) fail "print-ready is unhealthy";; *) pass "print-ready healthcheck";; esac ;;
  *starting*) warn "print-ready healthcheck still starting — wait 30s and re-run" ;;
  *) warn "print-ready health unknown: $STATE" ;; esac
case "$STATE" in *"restarts=0"*) ;; *) warn "print-ready has restarted (crash or out of memory?) — see logs below" ;; esac
docker stats --no-stream --format '  {{.Name}}: CPU {{.CPUPerc}}  MEM {{.MemUsage}}' "$PR_ID" ${APP_ID:+"$APP_ID"} 2>/dev/null

section "Configuration"
PR_TOKEN_HASH=$($DC exec -T print-ready sh -c 'printf %s "$PRINT_READY_TOKEN" | sha256sum | cut -c1-12' 2>/dev/null)
APP_TOKEN_HASH=$($DC exec -T app sh -c 'printf %s "$PRINT_READY_TOKEN" | sha256sum | cut -c1-12' 2>/dev/null)
EMPTY_HASH=$(printf '' | sha256sum | cut -c1-12)
if [ "$PR_TOKEN_HASH" = "$EMPTY_HASH" ]; then
  warn "PRINT_READY_TOKEN is empty — set it in .env for a second lock on the internal service"
elif [ "$PR_TOKEN_HASH" = "$APP_TOKEN_HASH" ]; then
  pass "PRINT_READY_TOKEN set and identical in both containers (fingerprint $PR_TOKEN_HASH)"
else
  fail "PRINT_READY_TOKEN differs between app and print-ready — run: $DC up -d (after editing .env)"
fi
APP_PR_URL=$($DC exec -T app sh -c 'printf %s "$PRINT_READY_URL"' 2>/dev/null)
[ -n "$APP_PR_URL" ] && pass "app has PRINT_READY_URL=$APP_PR_URL" || fail "app is missing PRINT_READY_URL (rebuild with the new docker-compose.yml)"
$DC exec -T print-ready sh -c 'ls -la /app/models /app/profiles' 2>&1 | sed 's/^/  /'
$DC exec -T print-ready sh -c 'test -s /app/models/realesr-general-x4v3.pth' && pass "Real-ESRGAN weights present" || fail "Real-ESRGAN weights missing in image (rebuild: $DC build --no-cache print-ready)"
$DC exec -T print-ready sh -c 'touch /data/.w && rm /data/.w' && pass "/data volume writable" || fail "/data is not writable by the service user"
$DC exec -T print-ready python -c "import torch, cv2, PIL, numpy, spandrel, fastapi; print('  torch', torch.__version__, '| threads', torch.get_num_threads(), '| opencv', cv2.__version__, '| pillow', PIL.__version__, '| numpy', numpy.__version__, '| spandrel', spandrel.__version__)" 2>&1

section "App container → service (network + token)"
if [ -n "$APP_ID" ]; then
  $DC exec -T app php -r '
    $base = rtrim(getenv("PRINT_READY_URL") ?: "http://print-ready:8000", "/");
    $tok = getenv("PRINT_READY_TOKEN") ?: "";
    $ctx = stream_context_create(["http" => ["header" => $tok !== "" ? "X-Print-Ready-Token: $tok\r\n" : "", "timeout" => 20, "ignore_errors" => true]]);
    foreach (["/health", "/capabilities"] as $p) {
      $body = @file_get_contents($base . $p, false, $ctx);
      $code = isset($http_response_header[0]) ? $http_response_header[0] : "no response";
      echo "  GET $p -> $code\n";
      if ($body === false || strpos($code, " 200") === false) { echo "  BODY: " . substr((string)$body, 0, 300) . "\n"; exit(1); }
    }
    exit(0);' && pass "app reaches print-ready with its token" || fail "app cannot reach print-ready (network or token problem)"
  $DC exec -T app php -l /var/www/html/api/print-ready.php 2>&1 | sed 's/^/  /'

  # QA button: the app container calls the PhotoCraft QA API with its key.
  if [ -n "$($DC exec -T app sh -c 'printf %s "$PHOTOCRAFT_QA_KEY"' 2>/dev/null)" ]; then
    pass "PHOTOCRAFT_QA_KEY set in app"
    $DC exec -T print-ready python -c "
import sys, io, numpy as np; from PIL import Image
a=np.zeros((300,300,4),np.uint8); a[50:250,50:250]=(200,40,60,255)
b=io.BytesIO(); Image.fromarray(a).save(b,'PNG',dpi=(300,300)); sys.stdout.buffer.write(b.getvalue())" \
      | $DC exec -T app sh -c 'cat > /tmp/qa-probe.png'
    $DC exec -T app php -r '
      $c = curl_init(getenv("PHOTOCRAFT_QA_URL"));
      curl_setopt_array($c, [CURLOPT_RETURNTRANSFER => true, CURLOPT_POST => true, CURLOPT_TIMEOUT => 120,
        CURLOPT_HTTPHEADER => ["X-API-Key: " . getenv("PHOTOCRAFT_QA_KEY")],
        CURLOPT_POSTFIELDS => ["file" => new CURLFile("/tmp/qa-probe.png", "image/png", "qa-probe.png")]]);
      $b = curl_exec($c); $s = curl_getinfo($c, CURLINFO_RESPONSE_CODE); $e = curl_error($c);
      @unlink("/tmp/qa-probe.png");
      echo "  QA API → HTTP $s" . ($e ? " ($e)" : "") . "\n";
      $d = json_decode((string)$b, true);
      if ($s == 200 && isset($d["score"])) { echo "  score {$d["score"]} band {$d["band"]}, " . count($d["checks"] ?? []) . " checks\n"; exit(0); }
      echo "  BODY: " . substr((string)$b, 0, 300) . "\n"; exit(1);' \
      && pass "QA API reachable with the configured key" || fail "QA API call failed (URL, key or network)"
  else
    fail "PHOTOCRAFT_QA_KEY is empty — add it to .env and run: $DC up -d app"
  fi
  $DC exec -T app sh -c 'grep -l "Print Ready" /var/www/html/assets/*.js >/dev/null 2>&1' \
    && pass "frontend bundle contains the Print Ready page" \
    || fail "deployed frontend has no Print Ready page (app image not rebuilt?)"
  $DC exec -T app sh -c 'php -r "echo \"  php upload_max_filesize=\".ini_get(\"upload_max_filesize\").\" post_max_size=\".ini_get(\"post_max_size\").\"\n\";"'
fi

section "Batch: service → Vault (lists assets and downloads one)"
$DC exec -T print-ready python - <<'PY' && pass "print-ready can read the Vault list and download a file" || fail "print-ready cannot read the Vault through http://app/api/nc-vault.php"
import json, os, urllib.request, urllib.parse
from app.batch import USER_AGENT
app = os.environ.get("APP_INTERNAL_URL", "http://app").rstrip("/")
def get(q, t=60):
    req = urllib.request.Request(f"{app}/api/nc-vault.php?{urllib.parse.urlencode(q)}", headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=t) as r:
            return r.read()
    except urllib.error.HTTPError as e:
        raise SystemExit(f"  HTTP {e.code} for {q.get('action')}: {e.read()[:300]!r}")
stats = json.loads(get({"action": "stats"})).get("data", {})
print("  vault counts:", ", ".join(f"{k}={v}" for k, v in stats.items()))
data = json.loads(get({"action": "view", "page": 1, "limit": 20})).get("data", {})
rows = data.get("rows") or []
print(f"  view total={data.get('total')} first page rows={len(rows)}")
imgs = [r for r in rows if (r.get("file_name") or "").lower().rsplit(".", 1)[-1] in ("png", "jpg", "jpeg", "webp", "tif", "tiff")]
if not imgs:
    raise SystemExit("  no image rows on the first page")
# The largest image shows real download speed; the batch downloads exactly like this.
img = max(imgs, key=lambda r: r.get("file_size_bytes") or 0)
print(f"  sample: {img.get('file_name')}  index size {(img.get('file_size_bytes') or 0) / 1e6:.1f} MB")
import time
from app.batch import fetch_asset
t0 = time.time()
body = fetch_asset(img["id"], progress=lambda got, exp, att, s: None)
dt = time.time() - t0
print(f"  downloaded {len(body) / 1e6:.1f} MB in {dt:.1f}s ({len(body) / 1e6 / max(dt, 0.01):.2f} MB/s), starts with {body[:8]!r}")
if img.get("file_size_bytes") and len(body) != img["file_size_bytes"]:
    print(f"  NOTE: file is {len(body)} bytes but the Vault index says {img['file_size_bytes']} (index out of date)")
if len(body) < 100:
    raise SystemExit("  download too small")
if dt > 60:
    print("  WARNING: downloads from the Vault are slow; each batch image will spend this long downloading")
PY

section "Smoke test inside the service (all 8 steps, real models)"
SMOKE_ARGS=()
[ -n "$VERBOSE" ] && SMOKE_ARGS+=("$VERBOSE")
if [ -n "$IMAGE" ]; then
  if [ -f "$IMAGE" ]; then
    # Streamed in, so the file is owned by the service user whatever its host permissions.
    $DC exec -T print-ready sh -c 'cat > /tmp/user-image' < "$IMAGE" && SMOKE_ARGS+=(--image /tmp/user-image)
    echo "  using your image: $IMAGE ($(du -h "$IMAGE" | cut -f1))"
  else
    fail "--image file not found: $IMAGE"
  fi
fi
SMOKE_OK=0
$DC exec -T print-ready python - ${SMOKE_ARGS[@]+"${SMOKE_ARGS[@]}"} < print-ready-service/tools/smoke_test.py && SMOKE_OK=1
[ "$SMOKE_OK" = 1 ] && pass "smoke test" || fail "smoke test (details above)"
$DC exec -T print-ready rm -f /tmp/user-image 2>/dev/null

if [ "$FULL" = 1 ]; then
  section "Full pytest suite inside the container"
  tar -C print-ready-service -cf - tests | $DC exec -T print-ready sh -c 'rm -rf /tmp/prt && mkdir -p /tmp/prt && tar -C /tmp/prt -xf -'
  $DC exec -T print-ready sh -c 'pip install --user --quiet --disable-pip-version-check pytest httpx 2>&1 | tail -2'
  if $DC exec -T -e DATA_DIR=/tmp/prt/data print-ready sh -c 'cd /app && python -m pytest -q -p no:cacheprovider -W ignore /tmp/prt/tests'; then
    pass "pytest suite"
  else
    fail "pytest suite (details above)"
  fi
  $DC exec -T print-ready rm -rf /tmp/prt
fi

if [ -n "$SESSION" ]; then
  section "Through the PHP API as a signed-in user ($APP_URL)"
  code=$(curl -s -A "DesignStudio-Test/1.0" -o /tmp/pr-caps.json -w '%{http_code}' -H "Authorization: Bearer $SESSION" "$APP_URL/api/print-ready.php?action=capabilities")
  echo "  capabilities → HTTP $code"
  if [ "$code" = 200 ]; then
    pass "PHP proxy: capabilities"
    # Small transparent test PNG, made with the service's own Python.
    $DC exec -T print-ready python -c "
import sys, io, numpy as np; from PIL import Image
a=np.zeros((200,200,4),np.uint8); a[40:160,40:160]=(200,40,60,255)
b=io.BytesIO(); Image.fromarray(a).save(b,'PNG'); sys.stdout.buffer.write(b.getvalue())" > /tmp/proxy-test.png
    resp=$(curl -s -A "DesignStudio-Test/1.0" -w '\n%{http_code}' -H "Authorization: Bearer $SESSION" \
      -F "file=@/tmp/proxy-test.png;type=image/png" -F 'options={"upscale":"off","target_width_in":1}' \
      "$APP_URL/api/print-ready.php?action=create")
    code=$(echo "$resp" | tail -1); body=$(echo "$resp" | head -n -1)
    echo "  create → HTTP $code $body"
    job=$(echo "$body" | sed -n 's/.*"id": *"\([0-9a-f]\{32\}\)".*/\1/p')
    if [ "$code" = 200 ] && [ -n "$job" ]; then
      pass "PHP proxy: create job"
      for i in $(seq 1 120); do
        st=$(curl -s -A "DesignStudio-Test/1.0" -H "Authorization: Bearer $SESSION" "$APP_URL/api/print-ready.php?action=status&id=$job")
        # The job's own status is the second key; step statuses come later.
        status=$(echo "$st" | sed -n 's/^{"id": *"[0-9a-f]*", *"status": *"\([a-z]*\)".*/\1/p')
        if [ "$status" = done ] || [ "$status" = failed ]; then break; fi
        sleep 2
      done
      echo "  status → $status"
      if [ "$status" = done ]; then
        pass "PHP proxy: job finished"
        name=$(echo "$st" | sed -n 's/.*"png": *"\([^"]*\)".*/\1/p' | head -1)
        code=$(curl -s -A "DesignStudio-Test/1.0" -o /tmp/proxy-out.png -w '%{http_code}' -H "Authorization: Bearer $SESSION" "$APP_URL/api/print-ready.php?action=file&id=$job&name=$name")
        size=$(stat -c %s /tmp/proxy-out.png 2>/dev/null || echo 0)
        [ "$code" = 200 ] && [ "$size" -gt 1000 ] && pass "PHP proxy: file download ($size bytes)" || fail "PHP proxy: file download (HTTP $code, $size bytes)"
      else
        fail "PHP proxy: job did not finish ($status)"; echo "$st" | head -c 1500; echo
      fi
    else
      fail "PHP proxy: create job"
    fi
    rm -f /tmp/proxy-test.png /tmp/proxy-out.png /tmp/pr-caps.json
  else
    fail "PHP proxy: capabilities → HTTP $code: $(head -c 300 /tmp/pr-caps.json)"
    echo "  401 = session token wrong/expired · 403 = user lacks Print Ready page access · 502 = service unreachable"
  fi
fi

section "Recent print-ready logs"
$DC logs --tail 60 print-ready 2>&1 | sed 's/^/  /'

section "Summary"
echo "  $PASS passed, $FAIL failed, $WARN warnings"
for f in ${FAILED[@]+"${FAILED[@]}"}; do echo "   ✕ $f"; done
echo "  Full log: $(pwd)/$LOG"
[ "$FAIL" = 0 ]
