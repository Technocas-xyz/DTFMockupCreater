<?php
// Sunburst generation queue. Included by api/collage.php ($db, $user, $action, $method).
//
//   GET  ?action=sunburst_list      search, filters, sort, pagination
//   GET  ?action=sunburst_get&id=   job, plan, collage files, event log, batch
//   GET  ?action=file&id=&token=    stream a stored image (ai_files id)
//   POST ?action=sunburst_retry     { ids[] }  failed / review jobs → new queued job (regeneration)
//   POST ?action=sunburst_delete    { ids[] }  soft delete; sunburst_restore undoes it

const COLLAGE_SB_RETRYABLE = ['Failed', 'Manual Review Required'];
const COLLAGE_SB_SORTS = ['created' => 'j.id', 'code' => 'j.code', 'niche' => 'p.niche', 'state' => 'j.state',
                          'cost' => 'j.actual_cost_usd', 'duration' => 'j.duration_ms', 'density' => 'j.density'];

function collageGalleryRoot(): string {
    return rtrim(getenv('COLLAGE_GALLERY_DIR') ?: '/var/lib/collage-data/gallery', '/');
}

if ($action === 'file') {
    collageRequire($user, 'read');
    $st = $db->prepare("SELECT rel_path, mime, bytes FROM ai_files WHERE id = ?");
    $st->execute([(int)($_GET['id'] ?? 0)]);
    $f = $st->fetch();
    if (!$f) collageFail(404, 'File not found');
    $root = realpath(collageGalleryRoot());
    $path = $root ? realpath($root . '/' . $f['rel_path']) : false;
    // The path comes from our own table, but it is still confined to the gallery.
    if (!$root || !$path || strpos($path, $root . DIRECTORY_SEPARATOR) !== 0 || !is_file($path)) {
        collageFail(404, 'The file is not available on this server');
    }
    header_remove('Content-Type');
    header('Content-Type: ' . (in_array($f['mime'], ['image/png', 'image/webp', 'image/jpeg'], true) ? $f['mime'] : 'application/octet-stream'));
    header('Content-Length: ' . filesize($path));
    header('Cache-Control: private, max-age=86400'); // files are never overwritten
    header('X-Content-Type-Options: nosniff');
    if (($_GET['download'] ?? '') === '1') header('Content-Disposition: attachment; filename="' . basename($path) . '"');
    readfile($path);
    exit;
}

if ($action === 'sunburst_list') {
    collageRequire($user, 'read');
    $where = ["j.kind = 'sunburst'"];
    $args = [];
    $where[] = ($_GET['deleted'] ?? '0') === '1' ? 'j.deleted_at IS NOT NULL' : 'j.deleted_at IS NULL';
    if (($q = trim((string)($_GET['q'] ?? ''))) !== '') {
        $where[] = "(j.code ILIKE ? OR p.code ILIKE ? OR p.niche ILIKE ? OR p.sub_niche ILIKE ? OR p.nano_niche ILIKE ? OR p.category ILIKE ?)";
        array_push($args, ...array_fill(0, 6, '%' . addcslashes($q, '%_\\') . '%'));
    }
    foreach (['state' => 'j.state', 'model' => 'j.model', 'quality' => 'j.quality', 'trend_type' => 'p.trend_type', 'category' => 'p.category'] as $param => $col) {
        $v = trim((string)($_GET[$param] ?? ''));
        if ($v !== '') { $where[] = "$col = ?"; $args[] = $v; }
    }
    if (($d = (int)($_GET['density'] ?? 0)) > 0) { $where[] = 'j.density = ?'; $args[] = $d; }
    if (($_GET['test'] ?? '') === 'hide') $where[] = 'j.is_test = FALSE';
    $sort = COLLAGE_SB_SORTS[$_GET['sort'] ?? 'created'] ?? 'j.id';
    $dir = strtolower($_GET['dir'] ?? 'desc') === 'asc' ? 'ASC' : 'DESC';
    $per = max(5, min(100, (int)($_GET['per_page'] ?? 25)));
    $page = max(1, (int)($_GET['page'] ?? 1));
    $w = implode(' AND ', $where);
    $from = "FROM ai_jobs j LEFT JOIN ai_plans p ON p.id = j.plan_id LEFT JOIN ai_plan_boards b ON b.id = j.board_id
             LEFT JOIN ai_batches bt ON bt.id = j.batch_id";

    $st = $db->prepare("SELECT COUNT(*) $from WHERE $w");
    $st->execute($args);
    $total = (int)$st->fetchColumn();
    $st = $db->prepare("SELECT j.id, j.code, j.state, j.model, j.requested_model, j.quality, j.size, j.density, j.attempts,
                               j.estimated_cost_usd, j.actual_cost_usd, j.duration_ms, j.review_reason, j.is_test, j.created_at,
                               j.submitted_at, j.completed_at, j.deleted_at, j.openai_batch_id, j.is_regeneration,
                               p.id AS plan_id, p.code AS plan_code, p.category, p.niche, p.sub_niche, p.nano_niche, p.trend_type, p.collage_type,
                               b.board_no, b.grid_cols, b.grid_rows, bt.code AS batch_code, bt.openai_status AS batch_status,
                               (SELECT f.id FROM ai_files f WHERE f.job_id = j.id AND f.role = 'thumbnail' ORDER BY f.version DESC LIMIT 1) AS thumb_id,
                               (SELECT f.id FROM ai_files f WHERE f.job_id = j.id AND f.role = 'sunburst_collage' ORDER BY f.version DESC LIMIT 1) AS collage_id,
                               (SELECT bool_and(u.priced) FROM ai_usage u WHERE u.job_id = j.id) AS priced,
                               (SELECT e.message FROM ai_job_events e WHERE e.job_id = j.id AND e.level = 'error' ORDER BY e.id DESC LIMIT 1) AS last_error
                        $from WHERE $w ORDER BY $sort $dir NULLS LAST, j.id DESC LIMIT $per OFFSET " . (($page - 1) * $per));
    $st->execute($args);
    $facets = [];
    foreach (['state' => 'state', 'model' => 'model', 'quality' => 'quality', 'density' => 'density'] as $k => $col) {
        $facets[$k] = $db->query("SELECT DISTINCT $col FROM ai_jobs WHERE kind = 'sunburst' AND deleted_at IS NULL AND $col IS NOT NULL ORDER BY 1")->fetchAll(PDO::FETCH_COLUMN);
    }
    $counts = $db->query("SELECT state, COUNT(*) AS n FROM ai_jobs WHERE kind = 'sunburst' AND deleted_at IS NULL GROUP BY state")->fetchAll(PDO::FETCH_KEY_PAIR);
    echo json_encode(['items' => $st->fetchAll(), 'total' => $total, 'page' => $page, 'per_page' => $per, 'facets' => $facets, 'counts' => $counts]);
    exit;
}

if ($action === 'sunburst_get') {
    collageRequire($user, 'read');
    $id = (int)($_GET['id'] ?? 0);
    $st = $db->prepare("SELECT j.*, p.code AS plan_code, p.category, p.niche, p.sub_niche, p.nano_niche, p.trend_type, p.collage_type,
                               p.audience, p.art_style, b.board_no, b.grid_cols, b.grid_rows, b.prompt AS board_prompt,
                               bt.code AS batch_code, bt.openai_status AS batch_status, bt.request_count, bt.completed_count, bt.failed_count
                        FROM ai_jobs j LEFT JOIN ai_plans p ON p.id = j.plan_id LEFT JOIN ai_plan_boards b ON b.id = j.board_id
                        LEFT JOIN ai_batches bt ON bt.id = j.batch_id WHERE j.id = ? AND j.kind = 'sunburst'");
    $st->execute([$id]);
    $job = $st->fetch();
    if (!$job) collageFail(404, 'Job not found');
    $job['request_payload'] = json_decode($job['request_payload'], true);
    unset($job['locked_by'], $job['locked_until']);
    $f = $db->prepare("SELECT id, role, version, rel_path, width, height, bytes, sha256, created_at FROM ai_files WHERE job_id = ? ORDER BY version DESC, id");
    $f->execute([$id]);
    $e = $db->prepare("SELECT at, level, from_state, to_state, message FROM ai_job_events WHERE job_id = ? ORDER BY id");
    $e->execute([$id]);
    $u = $db->prepare("SELECT model, mode, text_in_tokens, image_in_tokens, image_out_tokens, cost_usd, priced, recorded_at FROM ai_usage WHERE job_id = ? ORDER BY id");
    $u->execute([$id]);
    $a = $db->prepare("SELECT id, code, cell_index, name, stage, brief FROM ai_artworks WHERE board_id = ? AND deleted_at IS NULL ORDER BY cell_index");
    $a->execute([$job['board_id']]);
    $artworks = array_map(function ($r) { $r['brief'] = json_decode($r['brief'], true); return $r; }, $a->fetchAll());
    echo json_encode(['job' => $job, 'files' => $f->fetchAll(), 'events' => $e->fetchAll(), 'usage' => $u->fetchAll(), 'artworks' => $artworks]);
    exit;
}

if ($action === 'sunburst_retry') {
    if ($method !== 'POST') collageFail(405, 'POST required');
    collageRequire($user, 'write');
    $in = collageBody();
    $ids = collageIds($in);
    $confirmUncertain = !empty($in['confirm_uncertain']);
    $regenerate = !empty($in['regenerate']);
    $settings = collageLoadSettings($db);
    $eff = collageEffectiveModel($settings, collageLoadCaps($db), 'sunburst');
    if (!$eff['model']) collageFail(409, $eff['error']);
    $results = [];
    foreach ($ids as $id) {
        $db->beginTransaction();
        try {
            $st = $db->prepare("SELECT j.*, b.prompt AS board_prompt, b.grid_cols, b.grid_rows, b.size AS board_size
                                FROM ai_jobs j JOIN ai_plan_boards b ON b.id = j.board_id WHERE j.id = ? AND j.kind = 'sunburst' FOR UPDATE OF j");
            $st->execute([$id]);
            $j = $st->fetch();
            if (!$j || $j['deleted_at']) { $db->rollBack(); $results[] = ['id' => $id, 'ok' => false, 'error' => 'Job not found']; continue; }
            if (!in_array($j['state'], COLLAGE_SB_RETRYABLE, true)) {
                $db->rollBack(); $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'error' => "Only failed or review jobs can be retried (status: {$j['state']})"]; continue;
            }
            // A collage that was generated and stored only needs re-cropping, which is free.
            // Paying for a new image must be asked for explicitly.
            $has = $db->prepare("SELECT COUNT(*) FROM ai_files WHERE job_id = ? AND role = 'sunburst_collage'");
            $has->execute([$id]);
            if ((int)$has->fetchColumn() > 0 && !$regenerate) {
                $db->rollBack(); $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'has_collage' => true,
                    'error' => 'The collage was generated; use Re-crop (free). Choose Regenerate only if you want a new paid image']; continue;
            }
            // A submission that may have reached OpenAI is only retried once someone has checked.
            if ($j['submission_state'] === 'uncertain' && !$confirmUncertain) {
                $db->rollBack(); $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'error' => 'OpenAI may have run this already. Check the dashboard, then retry with confirmation']; continue;
            }
            $active = $db->prepare("SELECT COUNT(*) FROM ai_jobs WHERE board_id = ? AND kind = 'sunburst' AND deleted_at IS NULL
                                    AND state IN ('Sunburst Queued','Sunburst Processing','Sunburst Completed','Cropping','Cropped')");
            $active->execute([$j['board_id']]);
            if ((int)$active->fetchColumn() > 0) {
                $db->rollBack(); $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'error' => 'This collage already has an active or completed job']; continue;
            }
            if ($err = collageBudgetError($db, $settings, $j['estimated_cost_usd'] !== null ? (float)$j['estimated_cost_usd'] : null)) {
                $db->rollBack(); $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'error' => $err]; continue;
            }
            $n = $db->prepare("SELECT COUNT(*) FROM ai_jobs WHERE board_id = ? AND kind = 'sunburst'");
            $n->execute([$j['board_id']]);
            $ins = $db->prepare("INSERT INTO ai_jobs (kind, plan_id, board_id, parent_job_id, state, model, requested_model, quality, size, density,
                                     idempotency_key, estimated_cost_usd, request_payload, is_regeneration, is_test, created_by)
                                 VALUES ('sunburst', ?, ?, ?, 'Sunburst Queued', ?, ?, ?, ?, ?, ?, ?, CAST(? AS jsonb), TRUE, ?, ?) RETURNING id, code");
            $ins->execute([$j['plan_id'], $j['board_id'], $j['id'], $eff['model'], $eff['requested'], $j['quality'], $j['board_size'], $j['density'],
                           "sunburst:{$j['plan_id']}:{$j['board_id']}:r" . (int)$n->fetchColumn(), $j['estimated_cost_usd'],
                           json_encode(['prompt' => $j['board_prompt'], 'cols' => $j['grid_cols'], 'rows' => $j['grid_rows']]),
                           $j['is_test'] ? 'true' : 'false', $user['id']]);
            $new = $ins->fetch();
            $db->prepare("INSERT INTO ai_job_events (job_id, to_state, message) VALUES (?, 'Sunburst Queued', ?)")
               ->execute([$new['id'], "Regeneration of {$j['code']} queued by {$user['username']}"]);
            $db->prepare("INSERT INTO ai_job_events (job_id, message) VALUES (?, ?)")->execute([$j['id'], "Superseded by {$new['code']}"]);
            $db->prepare("UPDATE ai_plans SET status = 'Sunburst Queued', updated_at = NOW() WHERE id = ? AND status = 'Manual Review Required'")->execute([$j['plan_id']]);
            collageAudit($db, $user, 'sunburst.retry', 'job', $j['code'], ['new_job' => $new['code']]);
            $db->commit();
            $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => true, 'new' => $new['code']];
        } catch (Throwable $e) {
            if ($db->inTransaction()) $db->rollBack();
            error_log('[collage] retry failed: ' . $e->getMessage());
            $results[] = ['id' => $id, 'ok' => false, 'error' => 'Retry failed'];
        }
    }
    echo json_encode(['results' => $results]);
    exit;
}

if ($action === 'sunburst_delete' || $action === 'sunburst_restore') {
    if ($method !== 'POST') collageFail(405, 'POST required');
    collageRequire($user, 'write');
    $ids = collageIds(collageBody());
    $results = [];
    foreach ($ids as $id) {
        $st = $db->prepare("SELECT id, code, state, deleted_at FROM ai_jobs WHERE id = ? AND kind = 'sunburst'");
        $st->execute([$id]);
        $j = $st->fetch();
        if (!$j) { $results[] = ['id' => $id, 'ok' => false, 'error' => 'Job not found']; continue; }
        if ($action === 'sunburst_delete') {
            // A job at OpenAI keeps running and billing; hiding it would lose track of that.
            if ($j['state'] === 'Sunburst Processing') { $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'error' => 'Wait until the batch finishes']; continue; }
            if ($j['deleted_at']) { $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'error' => 'Already deleted']; continue; }
            $db->prepare("UPDATE ai_jobs SET deleted_at = NOW(), updated_at = NOW() WHERE id = ?")->execute([$id]);
        } else {
            if (!$j['deleted_at']) { $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'error' => 'Not deleted']; continue; }
            $db->prepare("UPDATE ai_jobs SET deleted_at = NULL, updated_at = NOW() WHERE id = ?")->execute([$id]);
        }
        collageAudit($db, $user, $action === 'sunburst_delete' ? 'sunburst.delete' : 'sunburst.restore', 'job', $j['code']);
        $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => true];
    }
    echo json_encode(['results' => $results]);
    exit;
}
