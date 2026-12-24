<?php
// ── AI Artwork Generation (Astra / Sunburst / Flare) ─────────────────────────
// Browser-facing endpoint: session auth, page access, audit log and reads.
// Paid OpenAI calls are NOT made here. They run in the collage worker, which
// reads the same tables, so a browser reload or PHP timeout can never create or
// repeat a paid request. The OpenAI key never reaches this file's responses.
//
//   GET  ?action=bootstrap        settings, model capabilities, prices, my rights
//   POST ?action=settings_save    admin: { key, value }
//   POST ?action=pricing_add      admin: { model, metric, mode, usd_per_million }
//   GET  ?action=audit            admin: recent audit log
//   POST ?action=astra_run        editor: { focus, categories[], plan_count, week_of }
//   GET  ?action=astra_runs       recent Astra research runs with their log
//   GET  ?action=plans_list       search, filters, sort, pagination
//   GET  ?action=plan_get&id=     plan, boards, planned artworks
//   POST ?action=plan_update      editor: { id, fields…, boards:[{id,prompt}] }
//   POST ?action=plan_approve     editor: { ids[] }  → creates Sunburst jobs
//   POST ?action=plan_reject      editor: { ids[], reason }
//   POST ?action=plan_delete      editor: { ids[] }   plan_restore: same

require_once __DIR__ . '/auth-helpers.php';
require_once __DIR__ . '/collage/schema.php';

header('Cache-Control: no-store');
header('Content-Type: application/json');

const COLLAGE_PAGES = ['trend', 'nicheplan', 'collagegen', 'collageproc', 'publishing'];
const COLLAGE_ROLE_RANK = ['viewer' => 1, 'editor' => 2, 'admin' => 3, 'superadmin' => 4];
const COLLAGE_SETTING_KEYS = ['models', 'processing', 'sunburst', 'flare', 'grids', 'queue', 'budget', 'upscale', 'astra', 'estimates', 'crop'];
const COLLAGE_TREND_TYPES = ['emerging', 'established', 'seasonal', 'evergreen'];
const COLLAGE_EDITABLE_PLAN_STATES = ['Awaiting Approval', 'Planned', 'Rejected'];
const COLLAGE_QUALITIES = ['low', 'medium', 'high', 'auto'];
const COLLAGE_METRICS = ['text_in', 'text_cached_in', 'image_in', 'image_cached_in', 'image_out', 'text_out'];

function collageFail(int $status, string $message): void {
    http_response_code($status);
    echo json_encode(['error' => $message]);
    exit;
}

function collageBody(): array {
    $in = json_decode(file_get_contents('php://input'), true);
    return is_array($in) ? $in : [];
}

function collageRank(array $user): int {
    return COLLAGE_ROLE_RANK[$user['role'] ?? 'viewer'] ?? 1;
}

// Reading needs any of the module's pages; changing things needs editor or higher
// plus the page; settings and prices need admin.
function collageRequire(array $user, string $level): void {
    $isSuper = ($user['role'] ?? '') === 'superadmin';
    $pages = $user['page_access'] ?? [];
    if (!$isSuper && !array_intersect(COLLAGE_PAGES, $pages)) collageFail(403, "You don't have access to AI Artwork Generation");
    $need = ['read' => 1, 'write' => 2, 'admin' => 3][$level];
    if (collageRank($user) < $need) collageFail(403, 'Your role does not allow this action');
}

function collageAudit(PDO $db, array $user, string $action, ?string $entity = null, ?string $entityId = null, $detail = null): void {
    $db->prepare("INSERT INTO ai_audit_log (user_id, username, action, entity, entity_id, detail, ip)
                  VALUES (?, ?, ?, ?, ?, CAST(? AS jsonb), ?)")
       ->execute([$user['id'] ?? null, $user['username'] ?? null, $action, $entity, $entityId,
                  $detail === null ? null : json_encode($detail), $_SERVER['REMOTE_ADDR'] ?? null]);
}

// Batch only. Use the configured model when it supports Batch, otherwise its
// fallback; null means neither does and generation must not start.
function collageEffectiveModel(array $settings, array $caps, string $role): array {
    $models = $settings['models'] ?? [];
    $primary = $models[$role] ?? '';
    $fallback = $models[$role . '_fallback'] ?? '';
    $batchOk = fn($m) => $m !== '' && !empty($caps[$m]['supports_batch']) && ($caps[$m]['available'] ?? true) !== false;
    if ($batchOk($primary)) return ['model' => $primary, 'requested' => $primary, 'fallback_used' => false, 'error' => null];
    if ($batchOk($fallback)) return ['model' => $fallback, 'requested' => $primary, 'fallback_used' => true, 'error' => null];
    return ['model' => null, 'requested' => $primary, 'fallback_used' => false,
            'error' => "No Batch-capable model is configured for $role"];
}

function collageLoadSettings(PDO $db): array {
    $out = [];
    foreach ($db->query("SELECT key, value FROM ai_settings") as $r) $out[$r['key']] = json_decode($r['value'], true);
    return $out;
}

function collageLoadCaps(PDO $db): array {
    $out = [];
    foreach ($db->query("SELECT model, role, available, supports_batch, supports_edits, sizes, qualities, source, verified_at, note
                         FROM ai_model_capabilities ORDER BY role, model") as $r) {
        $r['supports_batch'] = (bool)$r['supports_batch'];
        $r['supports_edits'] = (bool)$r['supports_edits'];
        $r['available'] = $r['available'] === null ? null : (bool)$r['available'];
        $r['sizes'] = json_decode($r['sizes'], true);
        $r['qualities'] = json_decode($r['qualities'], true);
        $out[$r['model']] = $r;
    }
    return $out;
}

$user = requireAuth();
$db = getDB();
try {
    initCollageSchema($db);
} catch (Throwable $e) {
    error_log('[collage-schema] ' . $e->getMessage());
    collageFail(500, 'The AI Artwork Generation tables could not be prepared');
}

$action = $_GET['action'] ?? '';
$method = $_SERVER['REQUEST_METHOD'];

if ($action === 'bootstrap') {
    collageRequire($user, 'read');
    $settings = collageLoadSettings($db);
    $caps = collageLoadCaps($db);
    $prices = $db->query("SELECT DISTINCT ON (model, metric, mode) model, metric, mode, usd_per_million, effective_from
                          FROM ai_pricing WHERE effective_from <= NOW()
                          ORDER BY model, metric, mode, effective_from DESC")->fetchAll();
    echo json_encode([
        'settings' => $settings,
        'capabilities' => array_values($caps),
        'effective' => [
            'sunburst' => collageEffectiveModel($settings, $caps, 'sunburst'),
            'flare' => collageEffectiveModel($settings, $caps, 'flare'),
        ],
        'prices' => $prices,
        // Only whether a key exists, never its value.
        'openai_configured' => trim((string)getenv('OPENAI_API_KEY')) !== '',
        'can' => ['write' => collageRank($user) >= 2, 'admin' => collageRank($user) >= 3],
    ]);
    exit;
}

if ($action === 'settings_save') {
    if ($method !== 'POST') collageFail(405, 'POST required');
    collageRequire($user, 'admin');
    $in = collageBody();
    $key = $in['key'] ?? '';
    $value = $in['value'] ?? null;
    if (!in_array($key, COLLAGE_SETTING_KEYS, true) || !is_array($value)) collageFail(400, 'Unknown setting');

    if ($key === 'models') {
        foreach ($value as $role => $id) {
            if (!is_string($id) || !preg_match('/^[A-Za-z0-9._:\/-]{0,120}$/', $id)) collageFail(400, "Invalid model id for $role");
        }
    }
    if ($key === 'processing') $value = ['mode' => 'batch', 'allow_synchronous' => false]; // Batch only
    if ($key === 'estimates') {
        $tok = $value['image_out_tokens'] ?? [];
        if (!is_array($tok)) collageFail(400, 'image_out_tokens must be an object');
        foreach ($tok as $k => $v) {
            if (!preg_match('/^[A-Za-z0-9._:\/-]+\|[a-z]+\|\d+x\d+$/', (string)$k) || !is_numeric($v) || $v < 0) {
                collageFail(400, "Invalid estimate '$k' (use model|quality|WIDTHxHEIGHT)");
            }
        }
        $value = ['image_out_tokens' => (object)$tok];
    }
    if ($key === 'queue') {
        $c = (int)($value['concurrency'] ?? 0);
        if ($c < 1 || $c > 20) collageFail(400, 'Concurrency must be between 1 and 20');
    }
    if ($key === 'budget') {
        foreach (['daily_usd', 'monthly_usd', 'per_job_usd'] as $f) {
            if (!isset($value[$f]) || !is_numeric($value[$f]) || $value[$f] < 0) collageFail(400, "Invalid budget: $f");
        }
    }

    $old = $db->prepare("SELECT value FROM ai_settings WHERE key = ?");
    $old->execute([$key]);
    $before = $old->fetchColumn();
    $db->prepare("INSERT INTO ai_settings (key, value, updated_by, updated_at) VALUES (?, CAST(? AS jsonb), ?, NOW())
                  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()")
       ->execute([$key, json_encode($value), $user['id']]);
    collageAudit($db, $user, 'settings.save', 'setting', $key, ['before' => $before ? json_decode($before, true) : null, 'after' => $value]);
    echo json_encode(['ok' => true, 'key' => $key, 'value' => $value]);
    exit;
}

if ($action === 'pricing_add') {
    if ($method !== 'POST') collageFail(405, 'POST required');
    collageRequire($user, 'admin');
    $in = collageBody();
    $model = (string)($in['model'] ?? '');
    $metric = (string)($in['metric'] ?? '');
    $mode = (string)($in['mode'] ?? 'standard');
    $price = $in['usd_per_million'] ?? null;
    if (!preg_match('/^[A-Za-z0-9._:\/-]{1,120}$/', $model)) collageFail(400, 'Invalid model');
    if (!in_array($metric, COLLAGE_METRICS, true)) collageFail(400, 'Invalid metric');
    if (!in_array($mode, ['standard', 'batch'], true)) collageFail(400, 'Invalid mode');
    if (!is_numeric($price) || $price < 0 || $price > 100000) collageFail(400, 'Invalid price');
    $db->prepare("INSERT INTO ai_pricing (model, metric, mode, usd_per_million, created_by) VALUES (?, ?, ?, ?, ?)")
       ->execute([$model, $metric, $mode, $price, $user['id']]);
    collageAudit($db, $user, 'pricing.add', 'pricing', $model, ['metric' => $metric, 'mode' => $mode, 'usd_per_million' => $price]);
    echo json_encode(['ok' => true]);
    exit;
}

if ($action === 'audit') {
    collageRequire($user, 'admin');
    $limit = max(1, min(500, (int)($_GET['limit'] ?? 100)));
    $st = $db->prepare("SELECT id, at, username, action, entity, entity_id, detail, ip FROM ai_audit_log ORDER BY id DESC LIMIT $limit");
    $st->execute();
    echo json_encode(['items' => $st->fetchAll()]);
    exit;
}

// Astra research runs and plan review. Included here so it shares the helpers above.
require __DIR__ . '/collage/plans.php';
require __DIR__ . '/collage/sunburst.php';
require __DIR__ . '/collage/crops.php';
require __DIR__ . '/collage/flare.php';

collageFail(400, 'Unknown action');
