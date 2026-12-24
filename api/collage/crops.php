<?php
// Cropped Sunburst artworks. Included by api/collage.php ($db, $user, $action, $method).
//
//   GET  ?action=crops&job=<id>          artworks of one collage with their latest crop, preview and checks
//   POST ?action=artwork_review          { ids[], decision: accept|exclude|reopen, note }
//   POST ?action=crop_rerun              { ids[] (job ids), options: {bg_tolerance, padding_pct, search_pct, min_fill} }

const COLLAGE_CROP_OPTION_LIMITS = [
    'bg_tolerance' => [4, 120], 'padding_pct' => [0, 0.25], 'search_pct' => [0.02, 0.3],
    'min_fill' => [0.0005, 0.05], 'center_tolerance' => [0.05, 0.5],
];
// Stages a person may decide on. Later stages belong to Flare and processing.
const COLLAGE_REVIEWABLE_STAGES = ['Cropped', 'Manual Review Required', 'Excluded'];

if ($action === 'crops') {
    collageRequire($user, 'read');
    $job = (int)($_GET['job'] ?? 0);
    $st = $db->prepare("SELECT board_id FROM ai_jobs WHERE id = ? AND kind = 'sunburst'");
    $st->execute([$job]);
    $board = $st->fetchColumn();
    if (!$board) collageFail(404, 'Job not found');
    $st = $db->prepare("SELECT a.id, a.code, a.cell_index, a.name, a.stage, a.flags, a.brief, a.updated_at,
                               c.id AS crop_id, c.version AS crop_version, c.width, c.height, c.bytes, c.meta, c.created_at AS cropped_at,
                               (SELECT t.id FROM ai_files t WHERE t.parent_file_id = c.id AND t.role = 'thumbnail' ORDER BY t.id DESC LIMIT 1) AS thumb_id,
                               (SELECT COUNT(*) FROM ai_files v WHERE v.artwork_id = a.id AND v.role = 'sunburst_crop') AS versions
                        FROM ai_artworks a
                        LEFT JOIN LATERAL (SELECT * FROM ai_files f WHERE f.artwork_id = a.id AND f.role = 'sunburst_crop'
                                           ORDER BY f.version DESC LIMIT 1) c ON TRUE
                        WHERE a.board_id = ? AND a.deleted_at IS NULL ORDER BY a.cell_index");
    $st->execute([$board]);
    $rows = array_map(function ($r) {
        foreach (['flags', 'brief', 'meta'] as $f) $r[$f] = $r[$f] === null ? null : json_decode($r[$f], true);
        return $r;
    }, $st->fetchAll());
    echo json_encode(['items' => $rows]);
    exit;
}

if ($action === 'artwork_review') {
    if ($method !== 'POST') collageFail(405, 'POST required');
    collageRequire($user, 'write');
    $in = collageBody();
    $ids = collageIds($in);
    $decision = $in['decision'] ?? '';
    $to = ['accept' => 'Cropped', 'exclude' => 'Excluded', 'reopen' => 'Manual Review Required'][$decision] ?? null;
    if (!$to) collageFail(400, 'decision must be accept, exclude or reopen');
    $note = mb_substr(trim((string)($in['note'] ?? '')), 0, 300);
    $results = [];
    foreach ($ids as $id) {
        $db->beginTransaction();
        try {
            $st = $db->prepare("SELECT a.id, a.code, a.stage, a.sunburst_job_id,
                                       (SELECT COUNT(*) FROM ai_files f WHERE f.artwork_id = a.id AND f.role = 'sunburst_crop') AS crops
                                FROM ai_artworks a WHERE a.id = ? AND a.deleted_at IS NULL FOR UPDATE");
            $st->execute([$id]);
            $a = $st->fetch();
            if (!$a) { $db->rollBack(); $results[] = ['id' => $id, 'ok' => false, 'error' => 'Artwork not found']; continue; }
            if (!in_array($a['stage'], COLLAGE_REVIEWABLE_STAGES, true)) {
                $db->rollBack(); $results[] = ['id' => $id, 'code' => $a['code'], 'ok' => false, 'error' => "Already {$a['stage']}"]; continue;
            }
            if ($decision === 'accept' && (int)$a['crops'] === 0) {
                $db->rollBack(); $results[] = ['id' => $id, 'code' => $a['code'], 'ok' => false, 'error' => 'There is no crop to accept; re-crop the collage first']; continue;
            }
            // Flags are kept as found; the decision is recorded next to them.
            $db->prepare("UPDATE ai_artworks SET stage = ?, qa_decided_by = ?, updated_at = NOW(),
                                 brief = brief || jsonb_build_object('crop_review', jsonb_build_object('decision', ?::text, 'by', ?::text, 'note', ?::text, 'at', NOW()))
                          WHERE id = ?")
               ->execute([$to, $user['id'], $decision, $user['username'], $note, $id]);
            if ($a['sunburst_job_id']) {
                $db->prepare("INSERT INTO ai_job_events (job_id, message) VALUES (?, ?)")
                   ->execute([$a['sunburst_job_id'], "{$a['code']}: crop {$decision}ed by {$user['username']}" . ($note ? " ($note)" : '')]);
            }
            collageAudit($db, $user, "artwork.$decision", 'artwork', $a['code'], $note ? ['note' => $note] : null);
            $db->commit();
            $results[] = ['id' => $id, 'code' => $a['code'], 'ok' => true];
        } catch (Throwable $e) {
            if ($db->inTransaction()) $db->rollBack();
            error_log('[collage] artwork_review failed: ' . $e->getMessage());
            $results[] = ['id' => $id, 'ok' => false, 'error' => 'Action failed'];
        }
    }
    echo json_encode(['results' => $results]);
    exit;
}

if ($action === 'crop_rerun') {
    if ($method !== 'POST') collageFail(405, 'POST required');
    collageRequire($user, 'write');
    $in = collageBody();
    $ids = collageIds($in);
    $opts = [];
    foreach ((array)($in['options'] ?? []) as $k => $v) {
        if (!isset(COLLAGE_CROP_OPTION_LIMITS[$k])) continue;
        [$lo, $hi] = COLLAGE_CROP_OPTION_LIMITS[$k];
        if (!is_numeric($v) || $v < $lo || $v > $hi) collageFail(400, "$k must be between $lo and $hi");
        $opts[$k] = $k === 'bg_tolerance' ? (int)$v : (float)$v;
    }
    $results = [];
    foreach ($ids as $id) {
        $db->beginTransaction();
        try {
            $st = $db->prepare("SELECT id, code, state, board_id, plan_id, deleted_at,
                                       (SELECT COUNT(*) FROM ai_files f WHERE f.job_id = j.id AND f.role = 'sunburst_collage') AS collages
                                FROM ai_jobs j WHERE id = ? AND kind = 'sunburst' FOR UPDATE");
            $st->execute([$id]);
            $j = $st->fetch();
            if (!$j || $j['deleted_at']) { $db->rollBack(); $results[] = ['id' => $id, 'ok' => false, 'error' => 'Job not found']; continue; }
            if (!(int)$j['collages']) { $db->rollBack(); $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'error' => 'No collage stored yet']; continue; }
            if (!in_array($j['state'], ['Cropped', 'Manual Review Required'], true)) {
                $db->rollBack(); $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'error' => "Cannot re-crop while {$j['state']}"]; continue;
            }
            $locked = $db->prepare("SELECT COUNT(*) FROM ai_artworks WHERE board_id = ? AND deleted_at IS NULL
                                    AND stage NOT IN ('Planned','Sunburst Queued','Sunburst Processing','Sunburst Completed','Cropped','Manual Review Required','Excluded')");
            $locked->execute([$j['board_id']]);
            if ((int)$locked->fetchColumn() > 0) {
                $db->rollBack(); $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => false, 'error' => 'Some artworks are already in Flare']; continue;
            }
            // Back to the crop queue; the worker writes new crop versions and keeps the old ones.
            $db->prepare("UPDATE ai_jobs SET state = 'Sunburst Completed', review_reason = NULL, next_attempt_at = NULL, updated_at = NOW(),
                                 request_payload = request_payload || jsonb_build_object('crop', CAST(? AS jsonb)) WHERE id = ?")
               ->execute([json_encode((object)$opts), $id]);
            $db->prepare("INSERT INTO ai_job_events (job_id, from_state, to_state, message, detail) VALUES (?, ?, 'Sunburst Completed', ?, CAST(? AS jsonb))")
               ->execute([$id, $j['state'], "Re-crop requested by {$user['username']}", json_encode(['options' => (object)$opts])]);
            $db->prepare("UPDATE ai_plans SET status = 'Cropping', updated_at = NOW() WHERE id = ? AND status IN ('Cropped','Manual Review Required')")->execute([$j['plan_id']]);
            collageAudit($db, $user, 'crop.rerun', 'job', $j['code'], ['options' => $opts]);
            $db->commit();
            $results[] = ['id' => $id, 'code' => $j['code'], 'ok' => true];
        } catch (Throwable $e) {
            if ($db->inTransaction()) $db->rollBack();
            error_log('[collage] crop_rerun failed: ' . $e->getMessage());
            $results[] = ['id' => $id, 'ok' => false, 'error' => 'Action failed'];
        }
    }
    echo json_encode(['results' => $results]);
    exit;
}
