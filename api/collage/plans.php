<?php
// Astra research runs and plan review. Included by api/collage.php, which has
// already authenticated the user and defined $db, $user, $action and $method.

function collageIds(array $in): array {
    $ids = array_values(array_unique(array_filter(array_map('intval', (array)($in['ids'] ?? [])), fn($n) => $n > 0)));
    if (!$ids) collageFail(400, 'No items selected');
    if (count($ids) > 200) collageFail(400, 'Select at most 200 items at a time');
    return $ids;
}

function collageSpend(PDO $db, string $unit): float {
    if (!in_array($unit, ['day', 'month'], true)) throw new InvalidArgumentException('bad unit');
    $st = $db->prepare("SELECT COALESCE(SUM(cost_usd), 0) FROM ai_usage WHERE is_test = FALSE AND recorded_at >= date_trunc('$unit', NOW())");
    $st->execute();
    return (float)$st->fetchColumn();
}

// Returns a message when the amount would break a configured limit, else null.
// Limits of 0 mean "no limit". Unknown estimates (null) cannot be checked here;
// the worker checks actual spend again before every paid submission.
function collageBudgetError(PDO $db, array $settings, ?float $amount, ?float $largestJob = null): ?string {
    $b = $settings['budget'] ?? [];
    if (empty($b['enforce'])) return null;
    $daily = (float)($b['daily_usd'] ?? 0);
    $monthly = (float)($b['monthly_usd'] ?? 0);
    $perJob = (float)($b['per_job_usd'] ?? 0);
    if ($perJob > 0 && $largestJob !== null && $largestJob > $perJob) {
        return sprintf('A collage is estimated at $%.2f, above the per-job limit of $%.2f', $largestJob, $perJob);
    }
    $amount = $amount ?? 0.0;
    if ($daily > 0 && collageSpend($db, 'day') + $amount > $daily) return sprintf('This would exceed the daily budget of $%.2f', $daily);
    if ($monthly > 0 && collageSpend($db, 'month') + $amount > $monthly) return sprintf('This would exceed the monthly budget of $%.2f', $monthly);
    return null;
}

// Cost of generating a plan's boards in Batch mode. Image output tokens come from
// real past usage for the same model, quality and size; if there is none yet, from
// the manual table in Settings; otherwise the estimate is unavailable (null).
function collageEstimate(PDO $db, array $settings, array $caps, array $boards, ?string $quality): array {
    static $priceCache = [], $avgCache = [];
    $eff = collageEffectiveModel($settings, $caps, 'sunburst');
    $model = $eff['model'];
    $quality = $quality ?: ($settings['sunburst']['quality'] ?? 'medium');
    if (!$model) return ['usd' => null, 'per_board' => [], 'missing' => [$eff['error']], 'model' => null, 'quality' => $quality];

    if (!isset($priceCache[$model])) {
        $st = $db->prepare("SELECT DISTINCT ON (metric) metric, usd_per_million FROM ai_pricing
                            WHERE model = ? AND mode = 'batch' AND effective_from <= NOW()
                            ORDER BY metric, effective_from DESC");
        $st->execute([$model]);
        $priceCache[$model] = array_column($st->fetchAll(), 'usd_per_million', 'metric');
    }
    $price = $priceCache[$model];
    $manual = (array)($settings['estimates']['image_out_tokens'] ?? []);

    $missing = [];
    $total = 0.0;
    $per = [];
    foreach ($boards as $b) {
        $size = $b['size'];
        $ck = "$model|$quality|$size";
        if (!array_key_exists($ck, $avgCache)) {
            $st = $db->prepare("SELECT AVG(u.image_out_tokens) FROM ai_usage u JOIN ai_jobs j ON j.id = u.job_id
                                WHERE j.kind = 'sunburst' AND u.model = ? AND j.quality = ? AND j.size = ?
                                  AND u.is_test = FALSE AND u.image_out_tokens > 0");
            $st->execute([$model, $quality, $size]);
            $avg = $st->fetchColumn();
            $avgCache[$ck] = $avg === null || $avg === false ? null : (float)$avg;
        }
        $outTokens = $avgCache[$ck] ?? (isset($manual[$ck]) ? (float)$manual[$ck] : null);
        $basis = $avgCache[$ck] !== null ? 'actual average' : ($outTokens !== null ? 'manual estimate' : null);
        if ($outTokens === null) $missing[$ck] = "image output tokens for $ck";
        if (!isset($price['image_out'])) $missing['p_out'] = "batch price image_out for $model";
        if (!isset($price['text_in'])) $missing['p_in'] = "batch price text_in for $model";
        if ($outTokens === null || !isset($price['image_out'], $price['text_in'])) { $per[] = null; continue; }
        $cost = ($outTokens * (float)$price['image_out'] + ceil(strlen($b['prompt']) / 4) * (float)$price['text_in']) / 1e6;
        $per[] = ['usd' => round($cost, 4), 'basis' => $basis];
        $total += $cost;
    }
    $known = !array_filter($per, fn($x) => $x === null);
    return ['usd' => $known && $per ? round($total, 4) : null, 'per_board' => $per,
            'missing' => array_values($missing), 'model' => $model, 'quality' => $quality];
}

function collagePlanRow(array $r): array {
    foreach (['evidence', 'meta'] as $f) if (isset($r[$f])) $r[$f] = json_decode($r[$f], true);
    return $r;
}

function collageBoardsFor(PDO $db, array $planIds): array {
    if (!$planIds) return [];
    $in = implode(',', array_fill(0, count($planIds), '?'));
    $st = $db->prepare("SELECT id, plan_id, board_no, density, grid_cols, grid_rows, size, background, prompt
                        FROM ai_plan_boards WHERE plan_id IN ($in) ORDER BY plan_id, board_no");
    $st->execute($planIds);
    $out = [];
    foreach ($st->fetchAll() as $b) $out[$b['plan_id']][] = $b;
    return $out;
}

// ── Astra research run ───────────────────────────────────────────────────────
if ($action === 'astra_run') {
    if ($method !== 'POST') collageFail(405, 'POST required');
    collageRequire($user, 'write');
    $in = collageBody();
    $settings = collageLoadSettings($db);
    if (trim((string)getenv('OPENAI_API_KEY')) === '') collageFail(409, 'OPENAI_API_KEY is not set on the server');
    if (trim((string)($settings['models']['astra'] ?? '')) === '') collageFail(409, 'Set the Astra model id in Settings first');

    $max = max(1, (int)($settings['astra']['max_plans_per_run'] ?? 10));
    $count = max(1, min($max, (int)($in['plan_count'] ?? 3)));
    $focus = mb_substr(trim((string)($in['focus'] ?? '')), 0, 500);
    $cats = array_slice(array_values(array_filter(array_map(fn($c) => mb_substr(trim((string)$c), 0, 60), (array)($in['categories'] ?? [])))), 0, 10);
    $week = $in['week_of'] ?? null;
    if ($week !== null && $week !== '' && !preg_match('/^\d{4}-\d{2}-\d{2}$/', (string)$week)) collageFail(400, 'week_of must be YYYY-MM-DD');
    $week = $week ?: null;

    if ($err = collageBudgetError($db, $settings, null)) collageFail(402, $err);

    $db->beginTransaction();
    try {
        // One research run at a time: a double click must not start two paid runs.
        $db->exec('SELECT pg_advisory_xact_lock(727301)');
        $active = $db->query("SELECT COUNT(*) FROM ai_jobs WHERE kind = 'astra' AND deleted_at IS NULL
                              AND state IN ('Astra Queued','Astra Processing')")->fetchColumn();
        if ((int)$active > 0) { $db->rollBack(); collageFail(409, 'An Astra research run is already in progress'); }
        $st = $db->prepare("INSERT INTO ai_jobs (kind, state, idempotency_key, model, request_payload, created_by)
                            VALUES ('astra', 'Astra Queued', ?, ?, CAST(? AS jsonb), ?) RETURNING id, code");
        $st->execute(['astra:' . bin2hex(random_bytes(10)), $settings['models']['astra'],
                      json_encode(['focus' => $focus, 'categories' => $cats, 'plan_count' => $count, 'week_of' => $week]), $user['id']]);
        $job = $st->fetch();
        $db->prepare("INSERT INTO ai_job_events (job_id, to_state, message) VALUES (?, 'Astra Queued', ?)")
           ->execute([$job['id'], "Queued by {$user['username']}"]);
        collageAudit($db, $user, 'astra.run', 'job', $job['code'], ['plan_count' => $count, 'focus' => $focus, 'categories' => $cats]);
        $db->commit();
    } catch (Throwable $e) {
        if ($db->inTransaction()) $db->rollBack();
        throw $e;
    }
    echo json_encode(['ok' => true, 'job' => $job]);
    exit;
}

if ($action === 'astra_runs') {
    collageRequire($user, 'read');
    $rows = $db->query("SELECT j.id, j.code, j.state, j.created_at, j.completed_at, j.actual_cost_usd, j.duration_ms,
                               j.review_reason, j.request_payload, u.username AS created_by_name,
                               (SELECT COUNT(*) FROM ai_plans p WHERE p.astra_job_id = j.id) AS plans_created,
                               (SELECT COALESCE(SUM(tool_calls), 0) FROM ai_usage x WHERE x.job_id = j.id) AS web_searches,
                               (SELECT bool_and(priced) FROM ai_usage x WHERE x.job_id = j.id) AS priced
                        FROM ai_jobs j LEFT JOIN users u ON u.id = j.created_by
                        WHERE j.kind = 'astra' AND j.deleted_at IS NULL ORDER BY j.id DESC LIMIT 20")->fetchAll();
    $events = [];
    if ($rows) {
        $ids = array_column($rows, 'id');
        $in = implode(',', array_fill(0, count($ids), '?'));
        $st = $db->prepare("SELECT job_id, at, level, message, detail FROM ai_job_events WHERE job_id IN ($in) ORDER BY id");
        $st->execute($ids);
        foreach ($st->fetchAll() as $e) { $e['detail'] = $e['detail'] ? json_decode($e['detail'], true) : null; $events[$e['job_id']][] = $e; }
    }
    foreach ($rows as &$r) {
        $r['request_payload'] = json_decode($r['request_payload'], true);
        $r['events'] = $events[$r['id']] ?? [];
    }
    echo json_encode(['items' => $rows]);
    exit;
}

// ── Plan list ────────────────────────────────────────────────────────────────
if ($action === 'plans_list') {
    collageRequire($user, 'read');
    $settings = collageLoadSettings($db);
    $caps = collageLoadCaps($db);

    $where = ['1=1'];
    $args = [];
    $deleted = ($_GET['deleted'] ?? '0') === '1';
    $where[] = $deleted ? 'p.deleted_at IS NOT NULL' : 'p.deleted_at IS NULL';
    if (($q = trim((string)($_GET['q'] ?? ''))) !== '') {
        $where[] = "(p.code ILIKE ? OR p.niche ILIKE ? OR p.sub_niche ILIKE ? OR p.nano_niche ILIKE ? OR p.category ILIKE ?)";
        array_push($args, ...array_fill(0, 5, '%' . addcslashes($q, '%_\\') . '%'));
    }
    foreach (['status' => 'p.status', 'trend_type' => 'p.trend_type', 'category' => 'p.category', 'collage_type' => 'p.collage_type'] as $param => $col) {
        $v = trim((string)($_GET[$param] ?? ''));
        if ($v !== '') { $where[] = "$col = ?"; $args[] = $v; }
    }
    if (($_GET['test'] ?? '') === 'hide') $where[] = 'p.is_test = FALSE';

    $sorts = ['created' => 'p.id', 'niche' => 'p.niche', 'status' => 'p.status', 'trend_type' => 'p.trend_type',
              'artworks' => 'p.artwork_count', 'density' => 'p.density', 'code' => 'p.code'];
    $sort = $sorts[$_GET['sort'] ?? 'created'] ?? 'p.id';
    $dir = strtolower($_GET['dir'] ?? 'desc') === 'asc' ? 'ASC' : 'DESC';
    $per = max(5, min(100, (int)($_GET['per_page'] ?? 25)));
    $page = max(1, (int)($_GET['page'] ?? 1));
    $w = implode(' AND ', $where);

    $st = $db->prepare("SELECT COUNT(*) FROM ai_plans p WHERE $w");
    $st->execute($args);
    $total = (int)$st->fetchColumn();

    $st = $db->prepare("SELECT p.* FROM ai_plans p WHERE $w ORDER BY $sort $dir, p.id DESC LIMIT $per OFFSET " . (($page - 1) * $per));
    $st->execute($args);
    $rows = array_map('collagePlanRow', $st->fetchAll());
    $boards = collageBoardsFor($db, array_column($rows, 'id'));
    foreach ($rows as &$r) {
        $bs = $boards[$r['id']] ?? [];
        $r['board_count'] = count($bs);
        $r['prompt_preview'] = $bs ? mb_substr($bs[0]['prompt'], 0, 240) : '';
        $r['evidence_count'] = count($r['evidence'] ?? []);
        $r['estimate'] = collageEstimate($db, $settings, $caps, $bs, $r['quality']);
        unset($r['evidence']); // full evidence comes with plan_get
    }
    unset($r);

    $facets = ['status' => [], 'trend_type' => [], 'category' => []];
    foreach (array_keys($facets) as $f) {
        $facets[$f] = $db->query("SELECT DISTINCT $f FROM ai_plans WHERE deleted_at IS NULL AND $f IS NOT NULL AND $f <> '' ORDER BY 1")->fetchAll(PDO::FETCH_COLUMN);
    }
    echo json_encode(['items' => $rows, 'total' => $total, 'page' => $page, 'per_page' => $per, 'facets' => $facets]);
    exit;
}

if ($action === 'plan_get') {
    collageRequire($user, 'read');
    $id = (int)($_GET['id'] ?? 0);
    $st = $db->prepare("SELECT * FROM ai_plans WHERE id = ?");
    $st->execute([$id]);
    $plan = $st->fetch();
    if (!$plan) collageFail(404, 'Plan not found');
    $plan = collagePlanRow($plan);
    $boards = collageBoardsFor($db, [$id])[$id] ?? [];
    $st = $db->prepare("SELECT id, code, board_id, cell_index, name, stage, qa_status, brief FROM ai_artworks
                        WHERE plan_id = ? AND deleted_at IS NULL ORDER BY board_id, cell_index");
    $st->execute([$id]);
    $artworks = array_map(function ($a) { $a['brief'] = json_decode($a['brief'], true); return $a; }, $st->fetchAll());
    $st = $db->prepare("SELECT id, code, kind, state, board_id, actual_cost_usd, submitted_at, completed_at FROM ai_jobs
                        WHERE plan_id = ? AND deleted_at IS NULL ORDER BY id");
    $st->execute([$id]);
    $settings = collageLoadSettings($db);
    $plan['estimate'] = collageEstimate($db, $settings, collageLoadCaps($db), $boards, $plan['quality']);
    echo json_encode(['plan' => $plan, 'boards' => $boards, 'artworks' => $artworks, 'jobs' => $st->fetchAll(),
                      'editable' => in_array($plan['status'], COLLAGE_EDITABLE_PLAN_STATES, true) && !$plan['deleted_at']]);
    exit;
}

// ── Plan edits and decisions ─────────────────────────────────────────────────
if ($action === 'plan_update') {
    if ($method !== 'POST') collageFail(405, 'POST required');
    collageRequire($user, 'write');
    $in = collageBody();
    $id = (int)($in['id'] ?? 0);
    $db->beginTransaction();
    try {
        $st = $db->prepare("SELECT * FROM ai_plans WHERE id = ? FOR UPDATE");
        $st->execute([$id]);
        $plan = $st->fetch();
        if (!$plan || $plan['deleted_at']) { $db->rollBack(); collageFail(404, 'Plan not found'); }
        if (!in_array($plan['status'], COLLAGE_EDITABLE_PLAN_STATES, true)) {
            $db->rollBack();
            collageFail(409, 'This plan has been approved and can no longer be edited');
        }

        $sets = [];
        $args = [];
        foreach (['category' => 120, 'niche' => 200, 'sub_niche' => 200, 'nano_niche' => 200, 'audience' => 600, 'art_style' => 600] as $f => $len) {
            if (!array_key_exists($f, $in)) continue;
            $v = trim((string)$in[$f]);
            if ($f === 'niche' && $v === '') { $db->rollBack(); collageFail(400, 'Niche cannot be empty'); }
            $sets[] = "$f = ?"; $args[] = mb_substr($v, 0, $len);
        }
        if (isset($in['trend_type'])) {
            if (!in_array($in['trend_type'], COLLAGE_TREND_TYPES, true)) { $db->rollBack(); collageFail(400, 'Invalid trend type'); }
            $sets[] = 'trend_type = ?'; $args[] = $in['trend_type'];
        }
        if (isset($in['quality'])) {
            if (!in_array($in['quality'], COLLAGE_QUALITIES, true)) { $db->rollBack(); collageFail(400, 'Invalid quality'); }
            $sets[] = 'quality = ?'; $args[] = $in['quality'];
        }
        if ($sets) {
            $sets[] = 'updated_at = NOW()';
            $args[] = $id;
            $db->prepare('UPDATE ai_plans SET ' . implode(', ', $sets) . ' WHERE id = ?')->execute($args);
        }
        $promptChanges = 0;
        foreach ((array)($in['boards'] ?? []) as $b) {
            $prompt = trim((string)($b['prompt'] ?? ''));
            if ($prompt === '' || mb_strlen($prompt) > 12000) { $db->rollBack(); collageFail(400, 'A board prompt must be 1 to 12000 characters'); }
            $u = $db->prepare("UPDATE ai_plan_boards SET prompt = ? WHERE id = ? AND plan_id = ? AND prompt <> ?");
            $u->execute([$prompt, (int)($b['id'] ?? 0), $id, $prompt]);
            $promptChanges += $u->rowCount();
        }
        // An edited concept is no longer a plain duplicate check match; keep the fingerprint in step.
        if (isset($in['niche']) || isset($in['sub_niche']) || isset($in['nano_niche'])) {
            $r = $db->prepare("SELECT niche, sub_niche, nano_niche FROM ai_plans WHERE id = ?");
            $r->execute([$id]);
            $n = $r->fetch();
            $norm = fn($s) => trim(preg_replace('/\s+/', ' ', preg_replace('/[^a-z0-9]+/', ' ', strtolower((string)$s))));
            $fp = sha1($norm($n['niche']) . '|' . $norm($n['sub_niche']) . '|' . $norm($n['nano_niche']));
            $db->prepare("UPDATE ai_plans SET concept_fingerprint = ? WHERE id = ?")->execute([$fp, $id]);
        }
        collageAudit($db, $user, 'plan.update', 'plan', $plan['code'], ['fields' => array_keys(array_diff_key($in, ['id' => 1, 'boards' => 1])), 'prompts_changed' => $promptChanges]);
        $db->commit();
    } catch (Throwable $e) {
        if ($db->inTransaction()) $db->rollBack();
        throw $e;
    }
    echo json_encode(['ok' => true]);
    exit;
}

if ($action === 'plan_approve') {
    if ($method !== 'POST') collageFail(405, 'POST required');
    collageRequire($user, 'write');
    $ids = collageIds(collageBody());
    $settings = collageLoadSettings($db);
    $caps = collageLoadCaps($db);
    $eff = collageEffectiveModel($settings, $caps, 'sunburst');
    if (!$eff['model']) collageFail(409, $eff['error'] . '. Check Settings and run Verify models.');

    $results = [];
    foreach ($ids as $id) {
        $db->beginTransaction();
        try {
            $st = $db->prepare("SELECT * FROM ai_plans WHERE id = ? FOR UPDATE");
            $st->execute([$id]);
            $plan = $st->fetch();
            if (!$plan || $plan['deleted_at']) { $db->rollBack(); $results[] = ['id' => $id, 'ok' => false, 'error' => 'Plan not found']; continue; }
            if (!in_array($plan['status'], COLLAGE_EDITABLE_PLAN_STATES, true)) { // a rejected plan may be approved after a rethink
                $db->rollBack();
                $results[] = ['id' => $id, 'code' => $plan['code'], 'ok' => false, 'error' => "Status is {$plan['status']}"];
                continue;
            }
            $evidence = json_decode($plan['evidence'], true) ?: [];
            if (!$evidence) { $db->rollBack(); $results[] = ['id' => $id, 'code' => $plan['code'], 'ok' => false, 'error' => 'A plan needs trend evidence before approval']; continue; }

            $boards = collageBoardsFor($db, [$id])[$id] ?? [];
            if (!$boards) { $db->rollBack(); $results[] = ['id' => $id, 'code' => $plan['code'], 'ok' => false, 'error' => 'Plan has no boards']; continue; }
            $quality = $plan['quality'] ?: ($settings['sunburst']['quality'] ?? 'medium');
            $est = collageEstimate($db, $settings, $caps, $boards, $quality);
            $largest = null;
            foreach ($est['per_board'] as $p) if ($p) $largest = max($largest ?? 0, $p['usd']);
            if ($err = collageBudgetError($db, $settings, $est['usd'], $largest)) {
                $db->rollBack();
                $results[] = ['id' => $id, 'code' => $plan['code'], 'ok' => false, 'error' => $err];
                continue;
            }

            $ins = $db->prepare("INSERT INTO ai_jobs (kind, plan_id, board_id, state, model, requested_model, quality, size, density,
                                     idempotency_key, estimated_cost_usd, request_payload, is_regeneration, is_test, created_by)
                                 VALUES ('sunburst', ?, ?, 'Sunburst Queued', ?, ?, ?, ?, ?, ?, ?, CAST(? AS jsonb), FALSE, ?, ?)
                                 ON CONFLICT (idempotency_key) DO NOTHING RETURNING id");
            $made = 0;
            foreach ($boards as $i => $b) {
                $ins->execute([$id, $b['id'], $eff['model'], $eff['requested'], $quality, $b['size'], $b['density'],
                               "sunburst:{$id}:{$b['board_no']}:r0", $est['per_board'][$i]['usd'] ?? null,
                               json_encode(['prompt' => $b['prompt'], 'cols' => $b['grid_cols'], 'rows' => $b['grid_rows']]),
                               $plan['is_test'] ? 'true' : 'false', $user['id']]);
                if ($ins->fetch()) $made++;
            }
            $db->prepare("UPDATE ai_plans SET status = 'Sunburst Queued', approved_by = ?, approved_at = NOW(), updated_at = NOW(),
                                 model = ?, quality = ?, estimated_cost_usd = ? WHERE id = ?")
               ->execute([$user['id'], $eff['model'], $quality, $est['usd'], $id]);
            $db->prepare("UPDATE ai_artworks SET stage = 'Sunburst Queued', updated_at = NOW() WHERE plan_id = ? AND stage = 'Planned'")->execute([$id]);
            collageAudit($db, $user, 'plan.approve', 'plan', $plan['code'], ['jobs_created' => $made, 'model' => $eff['model'], 'quality' => $quality, 'estimate_usd' => $est['usd']]);
            $db->commit();
            $results[] = ['id' => $id, 'code' => $plan['code'], 'ok' => true, 'jobs' => $made, 'fallback_used' => $eff['fallback_used']];
        } catch (Throwable $e) {
            if ($db->inTransaction()) $db->rollBack();
            error_log('[collage] approve failed: ' . $e->getMessage());
            $results[] = ['id' => $id, 'ok' => false, 'error' => 'Could not approve this plan'];
        }
    }
    echo json_encode(['results' => $results]);
    exit;
}

if (in_array($action, ['plan_reject', 'plan_delete', 'plan_restore'], true)) {
    if ($method !== 'POST') collageFail(405, 'POST required');
    collageRequire($user, 'write');
    $in = collageBody();
    $ids = collageIds($in);
    $reason = mb_substr(trim((string)($in['reason'] ?? '')), 0, 500);
    $results = [];
    foreach ($ids as $id) {
        $db->beginTransaction();
        try {
            $st = $db->prepare("SELECT id, code, status, deleted_at FROM ai_plans WHERE id = ? FOR UPDATE");
            $st->execute([$id]);
            $p = $st->fetch();
            if (!$p) { $db->rollBack(); $results[] = ['id' => $id, 'ok' => false, 'error' => 'Plan not found']; continue; }

            if ($action === 'plan_restore') {
                if (!$p['deleted_at']) { $db->rollBack(); $results[] = ['id' => $id, 'code' => $p['code'], 'ok' => false, 'error' => 'Not deleted']; continue; }
                $db->prepare("UPDATE ai_plans SET deleted_at = NULL, updated_at = NOW() WHERE id = ?")->execute([$id]);
                $db->prepare("UPDATE ai_artworks SET deleted_at = NULL WHERE plan_id = ?")->execute([$id]);
            } else {
                if ($p['deleted_at'] || !in_array($p['status'], COLLAGE_EDITABLE_PLAN_STATES, true)) {
                    $db->rollBack();
                    $results[] = ['id' => $id, 'code' => $p['code'], 'ok' => false, 'error' => 'Only plans that have not been sent to Sunburst can be changed'];
                    continue;
                }
                if ($action === 'plan_reject') {
                    $db->prepare("UPDATE ai_plans SET status = 'Rejected', rejected_reason = ?, updated_at = NOW() WHERE id = ?")->execute([$reason ?: null, $id]);
                } else {
                    $db->prepare("UPDATE ai_plans SET deleted_at = NOW(), updated_at = NOW() WHERE id = ?")->execute([$id]);
                    $db->prepare("UPDATE ai_artworks SET deleted_at = NOW() WHERE plan_id = ? AND deleted_at IS NULL")->execute([$id]);
                }
            }
            collageAudit($db, $user, $action === 'plan_restore' ? 'plan.restore' : ($action === 'plan_reject' ? 'plan.reject' : 'plan.delete'),
                         'plan', $p['code'], $reason ? ['reason' => $reason] : null);
            $db->commit();
            $results[] = ['id' => $id, 'code' => $p['code'], 'ok' => true];
        } catch (Throwable $e) {
            if ($db->inTransaction()) $db->rollBack();
            error_log("[collage] $action failed: " . $e->getMessage());
            $results[] = ['id' => $id, 'ok' => false, 'error' => 'Action failed'];
        }
    }
    echo json_encode(['results' => $results]);
    exit;
}
