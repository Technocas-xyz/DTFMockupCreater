<?php
// Flare reconstruction queue. Included by api/collage.php ($db, $user, $action, $method).
// Grouping and prompts are built by the worker (collage-worker/worker/flare.py) so there is
// one implementation; this file asks for it, lists results and handles retries.
//
//   POST ?action=flare_send     { ids[] (Sunburst job ids), individual: bool }
//   GET  ?action=flare_list     search, filters, sort, pagination
//   GET  ?action=flare_get&id=  job, sources (with their crops), collage, log, usage
//   POST ?action=flare_retry    { ids[] }  failed / review → new job with the same references
//   POST ?action=flare_delete   { ids[] }  not while at OpenAI; releases unfinished artworks back to Cropped
//
// Note: PDO treats "?" as a placeholder, so JSONB key tests use jsonb_exists(), not the ? operator.

const COLLAGE_FLARE_KINDS = "('flare','flare_single')";
const COLLAGE_FLARE_SORTS = ['created' => 'j.id', 'code' => 'j.code', 'niche' => 'p.niche', 'state' => 'j.state',
                             'cost' => 'j.actual_cost_usd', 'count' => 'j.density'];

if ($action === 'flare_send') {
    if ($method !== 'POST') collageFail(405, 'POST required');
    collageRequire($user, 'write');
    $in = collageBody();
    $ids = collageIds($in);
    $individual = !empty($in['individual']);
    $settings = collageLoadSettings($db);
    $eff = collageEffectiveModel($settings, collageLoadCaps($db), 'flare');
    if (!$eff['model']) collageFail(409, $eff['error'] . '. Check Settings and run Verify models.');
    $results = [];
    foreach ($ids as $id) {
        $st = $db->prepare("SELECT j.id, j.code, j.state, j.board_id,
                                   (SELECT COUNT(*) FROM ai_artworks a WHERE a.board_id = j.board_id AND a.deleted_at IS NULL AND a.stage = 'Cropped') AS ready,
                                   (SELECT COUNT(*) FROM ai_artworks a WHERE a.board_id = j.board_id AND a.deleted_at IS NULL AND a.stage = 'Manual Review Required') AS review
                            FROM ai_jobs j WHERE j.id = ? AND j.kind = 'sunburst' AND j.deleted_at IS NULL");
        $st->execute([$id]);
        $j = $st->fetch();
        if (!$j) { $results[] = ['id' => $id, 'ok' => false, 'error' => 'Collage not found']; continue; }
        if (!in_array($j['state'], ['Cropped', 'Manual Review Required'], true)) {
            $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'error' => "Not cropped yet ({$j['state']})"]; continue;
        }
        if ((int)$j['ready'] === 0) {
            $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'error' => 'No accepted crops waiting to be sent']; continue;
        }
        // The worker picks this up within seconds and builds the groups.
        $db->prepare("UPDATE ai_jobs SET request_payload = request_payload || jsonb_build_object('flare_request',
                          jsonb_build_object('individual', ?::boolean, 'by', ?::bigint, 'at', NOW())), updated_at = NOW() WHERE id = ?")
           ->execute([$individual ? 'true' : 'false', $user['id'], $id]);
        $db->prepare("INSERT INTO ai_job_events (job_id, message) VALUES (?, ?)")
           ->execute([$id, "Send to Flare requested by {$user['username']}" . ($individual ? ' (one artwork per request)' : '')
                           . ((int)$j['review'] ? "; {$j['review']} crop(s) still in review are not included" : '')]);
        collageAudit($db, $user, 'flare.send', 'job', $j['code'], ['individual' => $individual, 'ready' => (int)$j['ready']]);
        $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => true, 'ready' => (int)$j['ready'], 'in_review' => (int)$j['review']];
    }
    echo json_encode(['results' => $results]);
    exit;
}

if ($action === 'flare_list') {
    collageRequire($user, 'read');
    $where = ["j.kind IN " . COLLAGE_FLARE_KINDS];
    $args = [];
    $where[] = ($_GET['deleted'] ?? '0') === '1' ? 'j.deleted_at IS NOT NULL' : 'j.deleted_at IS NULL';
    if (($q = trim((string)($_GET['q'] ?? ''))) !== '') {
        $where[] = "(j.code ILIKE ? OR s.code ILIKE ? OR p.code ILIKE ? OR p.niche ILIKE ? OR p.sub_niche ILIKE ? OR p.nano_niche ILIKE ?)";
        array_push($args, ...array_fill(0, 6, '%' . addcslashes($q, '%_\\') . '%'));
    }
    foreach (['state' => 'j.state', 'model' => 'j.model', 'quality' => 'j.quality'] as $param => $col) {
        $v = trim((string)($_GET[$param] ?? ''));
        if ($v !== '') { $where[] = "$col = ?"; $args[] = $v; }
    }
    if (($_GET['test'] ?? '') === 'hide') $where[] = 'j.is_test = FALSE';
    $sort = COLLAGE_FLARE_SORTS[$_GET['sort'] ?? 'created'] ?? 'j.id';
    $dir = strtolower($_GET['dir'] ?? 'desc') === 'asc' ? 'ASC' : 'DESC';
    $per = max(5, min(100, (int)($_GET['per_page'] ?? 25)));
    $page = max(1, (int)($_GET['page'] ?? 1));
    $w = implode(' AND ', $where);
    $from = "FROM ai_jobs j LEFT JOIN ai_jobs s ON s.id = j.parent_job_id LEFT JOIN ai_plans p ON p.id = j.plan_id
             LEFT JOIN ai_batches bt ON bt.id = j.batch_id";
    $st = $db->prepare("SELECT COUNT(*) $from WHERE $w");
    $st->execute($args);
    $total = (int)$st->fetchColumn();
    $st = $db->prepare("SELECT j.id, j.code, j.kind, j.state, j.model, j.requested_model, j.quality, j.size, j.density, j.attempts,
                               j.estimated_cost_usd, j.actual_cost_usd, j.duration_ms, j.is_test, j.created_at, j.completed_at,
                               j.request_payload->>'retry_of' AS retry_of,
                               (SELECT MIN((x->>'cell_index')::int) FROM jsonb_array_elements(j.request_payload->'sources') x) AS first_cell,
                               (SELECT MAX((x->>'cell_index')::int) FROM jsonb_array_elements(j.request_payload->'sources') x) AS last_cell,
                               s.id AS source_job_id, s.code AS source_code, p.code AS plan_code, p.category, p.niche, p.sub_niche,
                               p.nano_niche, p.trend_type, p.collage_type, bt.code AS batch_code, bt.openai_status AS batch_status,
                               (SELECT f.id FROM ai_files f WHERE f.job_id = s.id AND f.role = 'thumbnail' AND f.artwork_id IS NULL ORDER BY f.version DESC LIMIT 1) AS source_thumb_id,
                               (SELECT f.id FROM ai_files f WHERE f.job_id = j.id AND f.role = 'thumbnail' ORDER BY f.version DESC LIMIT 1) AS thumb_id,
                               (SELECT f.id FROM ai_files f WHERE f.job_id = j.id AND f.role = 'flare_collage' ORDER BY f.version DESC LIMIT 1) AS collage_id,
                               (SELECT bool_and(u.priced) FROM ai_usage u WHERE u.job_id = j.id) AS priced,
                               (SELECT e.message FROM ai_job_events e WHERE e.job_id = j.id AND e.level = 'error' ORDER BY e.id DESC LIMIT 1) AS last_error
                        $from WHERE $w ORDER BY $sort $dir NULLS LAST, j.id DESC LIMIT $per OFFSET " . (($page - 1) * $per));
    $st->execute($args);
    $facets = [];
    foreach (['state', 'model', 'quality'] as $col) {
        $facets[$col] = $db->query("SELECT DISTINCT $col FROM ai_jobs WHERE kind IN " . COLLAGE_FLARE_KINDS . " AND deleted_at IS NULL AND $col IS NOT NULL ORDER BY 1")->fetchAll(PDO::FETCH_COLUMN);
    }
    $counts = $db->query("SELECT state, COUNT(*) FROM ai_jobs WHERE kind IN " . COLLAGE_FLARE_KINDS . " AND deleted_at IS NULL GROUP BY state")->fetchAll(PDO::FETCH_KEY_PAIR);
    echo json_encode(['items' => $st->fetchAll(), 'total' => $total, 'page' => $page, 'per_page' => $per, 'facets' => $facets, 'counts' => $counts]);
    exit;
}

if ($action === 'flare_get') {
    collageRequire($user, 'read');
    $id = (int)($_GET['id'] ?? 0);
    $st = $db->prepare("SELECT j.*, s.code AS source_code, p.code AS plan_code, p.category, p.niche, p.sub_niche, p.nano_niche,
                               p.trend_type, p.collage_type, bt.code AS batch_code, bt.openai_status AS batch_status
                        FROM ai_jobs j LEFT JOIN ai_jobs s ON s.id = j.parent_job_id LEFT JOIN ai_plans p ON p.id = j.plan_id
                        LEFT JOIN ai_batches bt ON bt.id = j.batch_id WHERE j.id = ? AND j.kind IN " . COLLAGE_FLARE_KINDS);
    $st->execute([$id]);
    $job = $st->fetch();
    if (!$job) collageFail(404, 'Flare job not found');
    $job['request_payload'] = json_decode($job['request_payload'], true);
    unset($job['locked_by'], $job['locked_until']);
    $s = $db->prepare("SELECT l.group_position, a.id, a.code, a.name, a.stage, a.cell_index, r.parent_file_id AS crop_id,
                              (SELECT t.id FROM ai_files t WHERE t.parent_file_id = r.parent_file_id AND t.role = 'thumbnail' ORDER BY t.id DESC LIMIT 1) AS thumb_id
                       FROM ai_artwork_links l JOIN ai_artworks a ON a.id = l.source_artwork_id
                       LEFT JOIN ai_files r ON r.job_id = l.flare_job_id AND r.artwork_id = a.id AND r.role = 'flare_reference'
                       WHERE l.flare_job_id = ? ORDER BY l.group_position");
    $s->execute([$id]);
    $f = $db->prepare("SELECT id, role, version, width, height, bytes, created_at FROM ai_files WHERE job_id = ? AND role IN ('flare_collage','thumbnail') AND artwork_id IS NULL ORDER BY version DESC, id");
    $f->execute([$id]);
    $e = $db->prepare("SELECT at, level, message FROM ai_job_events WHERE job_id = ? ORDER BY id");
    $e->execute([$id]);
    $u = $db->prepare("SELECT text_in_tokens, image_in_tokens, image_out_tokens, cost_usd, priced FROM ai_usage WHERE job_id = ? ORDER BY id");
    $u->execute([$id]);
    echo json_encode(['job' => $job, 'sources' => $s->fetchAll(), 'files' => $f->fetchAll(), 'events' => $e->fetchAll(), 'usage' => $u->fetchAll()]);
    exit;
}

if ($action === 'flare_retry') {
    if ($method !== 'POST') collageFail(405, 'POST required');
    collageRequire($user, 'write');
    $in = collageBody();
    $ids = collageIds($in);
    $confirmUncertain = !empty($in['confirm_uncertain']);
    $settings = collageLoadSettings($db);
    $eff = collageEffectiveModel($settings, collageLoadCaps($db), 'flare');
    if (!$eff['model']) collageFail(409, $eff['error']);
    $results = [];
    foreach ($ids as $id) {
        $db->beginTransaction();
        try {
            $st = $db->prepare("SELECT * FROM ai_jobs WHERE id = ? AND kind IN " . COLLAGE_FLARE_KINDS . " FOR UPDATE");
            $st->execute([$id]);
            $j = $st->fetch();
            if (!$j || $j['deleted_at']) { $db->rollBack(); $results[] = ['id' => $id, 'ok' => false, 'error' => 'Job not found']; continue; }
            if (!in_array($j['state'], ['Failed', 'Manual Review Required'], true)) {
                $db->rollBack(); $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'error' => "Only failed or review jobs can be retried ({$j['state']})"]; continue;
            }
            if ($j['submission_state'] === 'uncertain' && !$confirmUncertain) {
                $db->rollBack(); $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'error' => 'OpenAI may have run this already. Check the dashboard, then retry with confirmation']; continue;
            }
            $dup = $db->prepare("SELECT code FROM ai_jobs WHERE request_payload->>'retry_of' = ? AND deleted_at IS NULL");
            $dup->execute([(string)$id]);
            if ($c = $dup->fetchColumn()) { $db->rollBack(); $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'error' => "Already retried as $c"]; continue; }
            if ($err = collageBudgetError($db, $settings, $j['estimated_cost_usd'] !== null ? (float)$j['estimated_cost_usd'] : null)) {
                $db->rollBack(); $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'error' => $err]; continue;
            }
            $payload = json_decode($j['request_payload'], true);
            $payload['retry_of'] = $id;
            $ins = $db->prepare("INSERT INTO ai_jobs (kind, plan_id, board_id, parent_job_id, state, model, requested_model, quality, size, density,
                                     idempotency_key, estimated_cost_usd, request_payload, is_regeneration, is_test, created_by)
                                 VALUES (?, ?, ?, ?, 'Flare Queued', ?, ?, ?, ?, ?, ?, ?, CAST(? AS jsonb), TRUE, ?, ?) RETURNING id, code");
            $ins->execute([$j['kind'], $j['plan_id'], $j['board_id'], $j['parent_job_id'], $eff['model'], $eff['requested'], $j['quality'],
                           $j['size'], $j['density'], $j['idempotency_key'] . ':retry:' . $id, $j['estimated_cost_usd'], json_encode($payload),
                           $j['is_test'] ? 'true' : 'false', $user['id']]);
            $new = $ins->fetch();
            // Same references, same positions: copy the reference records and links to the new job.
            $db->prepare("INSERT INTO ai_files (role, artwork_id, job_id, version, parent_file_id, rel_path, sha256, width, height, bytes, mime, meta, is_test)
                          SELECT role, artwork_id, ?, version, parent_file_id, rel_path, sha256, width, height, bytes, mime, meta, is_test
                          FROM ai_files WHERE job_id = ? AND role = 'flare_reference'")->execute([$new['id'], $id]);
            $db->prepare("INSERT INTO ai_artwork_links (source_artwork_id, flare_job_id, group_position)
                          SELECT source_artwork_id, ?, group_position FROM ai_artwork_links WHERE flare_job_id = ?")->execute([$new['id'], $id]);
            $db->prepare("UPDATE ai_artworks SET stage = 'Flare Queued', flare_job_id = ?, updated_at = NOW()
                          WHERE id IN (SELECT source_artwork_id FROM ai_artwork_links WHERE flare_job_id = ?)")->execute([$new['id'], $id]);
            $db->prepare("INSERT INTO ai_job_events (job_id, to_state, message) VALUES (?, 'Flare Queued', ?)")
               ->execute([$new['id'], "Retry of {$j['code']} queued by {$user['username']}"]);
            $db->prepare("INSERT INTO ai_job_events (job_id, message) VALUES (?, ?)")->execute([$id, "Superseded by {$new['code']}"]);
            collageAudit($db, $user, 'flare.retry', 'job', $j['code'], ['new_job' => $new['code']]);
            $db->commit();
            $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => true, 'new' => $new['code']];
        } catch (Throwable $e) {
            if ($db->inTransaction()) $db->rollBack();
            error_log('[collage] flare_retry failed: ' . $e->getMessage());
            $results[] = ['id' => $id, 'ok' => false, 'error' => 'Retry failed'];
        }
    }
    echo json_encode(['results' => $results]);
    exit;
}

if ($action === 'flare_delete' || $action === 'flare_restore') {
    if ($method !== 'POST') collageFail(405, 'POST required');
    collageRequire($user, 'write');
    $ids = collageIds(collageBody());
    $results = [];
    foreach ($ids as $id) {
        $db->beginTransaction();
        try {
            $st = $db->prepare("SELECT id, code, state, deleted_at FROM ai_jobs WHERE id = ? AND kind IN " . COLLAGE_FLARE_KINDS . " FOR UPDATE");
            $st->execute([$id]);
            $j = $st->fetch();
            if (!$j) { $db->rollBack(); $results[] = ['id' => $id, 'ok' => false, 'error' => 'Job not found']; continue; }
            if ($action === 'flare_delete') {
                if ($j['state'] === 'Flare Processing') { $db->rollBack(); $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'error' => 'Wait until the batch finishes']; continue; }
                if ($j['deleted_at']) { $db->rollBack(); $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'error' => 'Already deleted']; continue; }
                $db->prepare("UPDATE ai_jobs SET deleted_at = NOW(), updated_at = NOW() WHERE id = ?")->execute([$id]);
                // Artworks this job had not finished go back to the pool so they can be sent again.
                $rel = $db->prepare("UPDATE ai_artworks SET stage = 'Cropped', updated_at = NOW() WHERE flare_job_id = ? AND stage IN ('Flare Queued','Flare Processing')");
                $rel->execute([$id]);
                $released = $rel->rowCount();
            } else {
                if (!$j['deleted_at']) { $db->rollBack(); $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'error' => 'Not deleted']; continue; }
                $busy = $db->prepare("SELECT COUNT(*) FROM ai_artwork_links l JOIN ai_artworks a ON a.id = l.source_artwork_id
                                      WHERE l.flare_job_id = ? AND a.flare_job_id <> l.flare_job_id AND a.stage NOT IN ('Cropped')");
                $busy->execute([$id]);
                if ((int)$busy->fetchColumn() > 0) { $db->rollBack(); $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'error' => 'Its artworks are now in another Flare job']; continue; }
                $db->prepare("UPDATE ai_jobs SET deleted_at = NULL, updated_at = NOW() WHERE id = ?")->execute([$id]);
                if ($j['state'] === 'Flare Queued') {
                    $db->prepare("UPDATE ai_artworks SET stage = 'Flare Queued', flare_job_id = ? WHERE id IN (SELECT source_artwork_id FROM ai_artwork_links WHERE flare_job_id = ?)")->execute([$id, $id]);
                }
                $released = 0;
            }
            collageAudit($db, $user, $action === 'flare_delete' ? 'flare.delete' : 'flare.restore', 'job', $j['code'], ['released_artworks' => $released]);
            $db->commit();
            $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => true, 'released' => $released];
        } catch (Throwable $e) {
            if ($db->inTransaction()) $db->rollBack();
            error_log("[collage] $action failed: " . $e->getMessage());
            $results[] = ['id' => $id, 'ok' => false, 'error' => 'Action failed'];
        }
    }
    echo json_encode(['results' => $results]);
    exit;
}
