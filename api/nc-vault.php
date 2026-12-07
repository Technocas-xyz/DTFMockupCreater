<?php
/**
 * The Design Studio Vault's data, straight from Nextcloud (see api/vault/lib.php).
 * Every action answers { success, data } like the Printshop bridge did, so the
 * screens did not change shape.
 *
 *  GET  view, stats, facets, revision, references, detail, links, export
 *  GET  tree    — one customer's Nextcloud folders and files, read live (CRM lead panel)
 *  GET  thumb (Nextcloud preview, cached), content (the file), head (header facts)
 *  GET  ps_ids  — the Printshop asset id of a file, only for the two flows that
 *               still go through Printshop: the Artwork Editor's save-back and
 *               Task Management's artwork links.
 *  PUT  details, ref_save        POST final, move, bulk, ref_create, ref_move, trash, relabel, delete
 */
require __DIR__ . '/vault/lib.php';

function out($data, $status = 200) {
    http_response_code($status);
    header('Content-Type: application/json');
    header('Cache-Control: private, no-store');
    echo json_encode($status < 400 ? ['success' => true, 'data' => $data] : ['success' => false, 'message' => $data], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    exit;
}
function body() { $b = json_decode(file_get_contents('php://input') ?: '{}', true); return is_array($b) ? $b : []; }
function need_method($m) { if (($_SERVER['REQUEST_METHOD'] ?? 'GET') !== $m) out("Use $m for this action", 405); }

$action = $_GET['action'] ?? '';
if (!vault_config()['configured']) out('Nextcloud is not configured for the Design Studio', 500);

// ── Rows ────────────────────────────────────────────────────────────────────
const PROD = '(COALESCE(p_final,0)=1 OR production_base=1)';
const EFFECTIVE_STATUS = "COALESCE(p_status, CASE WHEN p_final=1 THEN 'Approved' ELSE status_base END)";
const CATEGORY_SQL = [
    'reference' => "lifecycle='REF'",
    'source' => "lifecycle IN ('SRC','OUT')",
    'wrk' => "(lifecycle IN ('WRK','FNL') AND NOT " . PROD . ')',
    'fnl' => "(lifecycle='FNLA' OR (lifecycle IN ('FNL','WRK') AND " . PROD . '))',
    'mockup' => "lifecycle IN ('MOCK','MU')",
    'pr' => '(' . PROD . " AND lifecycle IN ('FNLA','FNL','WRK'))",
    'gangsheet' => "lifecycle='GS'",
    // CRM vault (25 Nov 2026): files sent to the customer kept burying what agents save from the chat.
    // Extra keys only; the studio's own views above are unchanged.
    'notsent' => "COALESCE(lifecycle,'') <> 'OUT'",
    'srconly' => "lifecycle='SRC'",
    'sent' => "lifecycle='OUT'",
];

function iso($ts) { return $ts ? gmdate('Y-m-d\TH:i:s\Z', (int)$ts) : null; }
/** One file as the screens read it (the Printshop view row's field names). */
function row_out(array $r) {
    $prod = (int)$r['p_final'] === 1 || (int)$r['production_base'] === 1;
    $status = $r['p_status'] ?: ((int)$r['p_final'] === 1 ? 'Approved' : $r['status_base']);
    return [
        'id' => (string)$r['fileid'], 'file_name' => $r['file_name'], 'path' => $r['path'], 'folder' => $r['folder'],
        'entity_key' => $r['customer_folder'], 'entity_name' => $r['entity_name'] ?: null, 'root' => $r['root'],
        'lifecycle_code' => $r['lifecycle'], 'artwork_code' => $r['artwork_code'], 'asset_number' => $r['asset_number'] ? (int)$r['asset_number'] : null,
        'asset_type' => $r['asset_type'], 'status' => $status, 'production_ready' => $prod, 'qa_approved' => (int)$r['p_qa'] === 1,
        'mime_type' => $r['mime'], 'file_size_bytes' => (int)$r['size'], 'source_modified_at' => iso($r['modified']), 'created_at' => iso($r['modified']),
        'version_no' => (int)$r['version'], 'preview_key' => $r['etag'], 'order_type' => $r['order_type'],
        'width_px' => $r['width'] !== null ? (int)$r['width'] : null, 'height_px' => $r['height'] !== null ? (int)$r['height'] : null,
        'dpi' => $r['dpi'] !== null ? (int)$r['dpi'] : null, 'has_alpha' => $r['alpha'] === null ? null : (int)$r['alpha'] === 1,
        'artwork_name' => $r['p_artwork_name'], 'garment' => $r['p_garment'], 'garment_color' => $r['p_garment_color'], 'view_side' => $r['p_view_side'],
        'designs' => $r['p_designs'] !== null ? (int)$r['p_designs'] : null, 'qty' => $r['p_qty'] !== null ? (int)$r['p_qty'] : null,
        'utilization_pct' => $r['p_utilization_pct'] !== null ? (float)$r['p_utilization_pct'] : null,
        'kind' => $r['kind'], 'source' => 'nextcloud',
    ];
}
function ref_out(array $r) {
    $row = row_out($r);
    $text = $r['kind'] === 'text';
    preg_match('/^(REF-\d{6})/i', $r['file_name'], $m);
    $code = $text ? strtoupper($m[1] ?? $r['file_name']) : ($r['artwork_code'] ? $r['artwork_code'] . '-' . $r['lifecycle'] : 'ART-' . str_pad((string)$r['fileid'], 6, '0', STR_PAD_LEFT));
    $themes = array_values(array_filter(array_map('trim', explode(',', (string)$r['p_ref_themes']))));
    return $row + [
        'asset_id' => $text ? null : (string)$r['fileid'], 'ref_id' => $text ? (string)$r['fileid'] : null, 'file_id' => (string)$r['fileid'],
        'reference_code' => $code, 'added_at' => iso($r['modified']), 'ref_type' => $r['p_ref_type'] ?: ($text ? 'text' : 'image'),
        'summary' => $r['p_ref_summary'], 'customer_text' => $r['ref_text'], 'themes' => $themes, 'added_by_name' => null,
    ];
}

/** WHERE for the shared filters. `$skipCategory` for the cards, which count every view under the same filters. */
function where_for(array $q, array &$args, $skipCategory = false) {
    $w = ['is_thumb=0'];
    $add = function ($sql, ...$v) use (&$w, &$args) { $w[] = $sql; foreach ($v as $x) $args[] = $x; };
    if (!$skipCategory && !empty($q['category']) && isset(CATEGORY_SQL[$q['category']])) $w[] = CATEGORY_SQL[$q['category']];
    if (!empty($q['search'])) { $s = '%' . $q['search'] . '%'; $add('(file_name LIKE ? OR path LIKE ? OR entity_name LIKE ? OR artwork_code LIKE ? OR p_artwork_name LIKE ?)', $s, $s, $s, $s, $s); }
    if (!empty($q['entity_search'])) $add('entity_name LIKE ?', '%' . $q['entity_search'] . '%');
    if (!empty($q['entity_key'])) $add('customer_folder = ?', $q['entity_key']);
    // Lead / Customer (Printshop, 29 Nov 2026): a customer's file is the customer's, one with only a lead the lead's.
    // The names come from Printshop's own lists (ps_entity_kinds), customer first.
    if (($q['entity_kind'] ?? '') === 'customer' || ($q['entity_kind'] ?? '') === 'lead') {
        ps_entity_kinds();
        $add('lower(entity_name) IN (SELECT name_lower FROM entity_kinds WHERE kind = ?)', $q['entity_kind']);
    }
    if (!empty($q['folder'])) $add('folder = ?', $q['folder']);
    if (!empty($q['root'])) $add('root = ?', $q['root']);
    if (!empty($q['format'])) $add('ext = ?', strtolower($q['format']));
    if (!empty($q['order_type'])) $add('order_type = ?', $q['order_type']);
    if (($q['status'] ?? '') === 'Added') $w[] = EFFECTIVE_STATUS . " IN ('Source Received','Reference Received','Mockup Ready','In Design')";
    elseif (!empty($q['status'])) $add(EFFECTIVE_STATUS . ' = ?', $q['status']);
    if (($q['qa'] ?? '') === 'yes') $w[] = 'COALESCE(p_qa,0)=1';
    if (($q['qa'] ?? '') === 'no') $w[] = 'COALESCE(p_qa,0)=0';
    if (($q['ready'] ?? '') === 'yes') $w[] = PROD;
    if (($q['ready'] ?? '') === 'no') $w[] = 'NOT ' . PROD;
    // The shop's days are Asia/Karachi days, as in Printshop.
    $tz = new DateTimeZone('Asia/Karachi');
    if (!empty($q['from']) && preg_match('/^\d{4}-\d{2}-\d{2}$/', $q['from'])) $add('modified >= ?', (new DateTime($q['from'] . ' 00:00:00', $tz))->getTimestamp());
    if (!empty($q['to']) && preg_match('/^\d{4}-\d{2}-\d{2}$/', $q['to'])) $add('modified < ?', (new DateTime($q['to'] . ' 00:00:00', $tz))->modify('+1 day')->getTimestamp());
    if (!empty($q['ref_type'])) $add("COALESCE(p_ref_type, CASE kind WHEN 'text' THEN 'text' ELSE 'image' END) = ?", $q['ref_type']);
    return 'WHERE ' . implode(' AND ', $w);
}
function page_args(array $q, $default = 10) {
    $limit = min(100, max(5, (int)($q['limit'] ?? $default) ?: $default));
    $page = max(1, (int)($q['page'] ?? 1));
    return [$page, $limit];
}
function list_rows(array $q, $default = 10) {
    $db = vault_db();
    $args = [];
    $where = where_for($q, $args);
    $total = $db->prepare("SELECT COUNT(*) FROM files $where"); $total->execute($args);
    [$page, $limit] = page_args($q, $default);
    $order = ($q['sort'] ?? '') === 'added_asc' ? 'ASC' : 'DESC';
    $s = $db->prepare("SELECT * FROM files $where ORDER BY modified $order, file_name LIMIT ? OFFSET ?");
    $s->execute(array_merge($args, [$limit, ($page - 1) * $limit]));
    $rows = $s->fetchAll();
    // Resolution and transparency are read from the listed files' own headers, once each.
    // Optional: a busy index (the sync writing) must never fail the list itself.
    try { $filled = vault_fill_headers($rows); } catch (Throwable $e) { error_log('vault: header fill skipped: ' . $e->getMessage()); $filled = 0; }
    if ($filled) { $s->execute(array_merge($args, [$limit, ($page - 1) * $limit])); $rows = $s->fetchAll(); }
    return [$rows, (int)$total->fetchColumn(), $page, $limit];
}
/** A file for thumb/content: the vault's own, or one the folder view listed (documents and the like). */
function any_row($id) {
    $s = vault_db()->prepare('SELECT * FROM files WHERE fileid=?');
    $s->execute([(int)$id]);
    if ($r = $s->fetch()) return $r;
    $s = vault_db()->prepare('SELECT * FROM other_files WHERE fileid=?');
    $s->execute([(int)$id]);
    if ($r = $s->fetch()) return $r + ['is_thumb' => 0, 'lifecycle' => null, 'other' => true];
    out('This file is no longer in the vault', 404);
}
function file_row($id) {
    $s = vault_db()->prepare('SELECT * FROM files WHERE fileid=?');
    $s->execute([(int)$id]);
    $r = $s->fetch();
    if (!$r) out('This file is no longer in the vault', 404);
    return $r;
}
function ids_from($b) {
    $ids = array_values(array_unique(array_filter(array_map('intval', (array)($b['ids'] ?? [])))));
    if (!$ids) out('Select at least one file', 400);
    if (count($ids) > 200) out('Select at most 200 files at a time', 400);
    return $ids;
}
/** Writes dk: properties to Nextcloud, then mirrors them in the index. */
function save_props($row, array $props) {
    vault_proppatch($row['path'], $props);
    $cols = []; $args = [];
    foreach (vault_prop_columns(array_map(fn($v) => $v === null ? '' : (string)$v, $props)) as $col => $v) {
        $key = $col === 'ref_text' ? 'ref_text' : substr($col, 2);
        if (!array_key_exists($key, $props)) continue;
        $cols[] = "$col=?"; $args[] = $v === '' ? null : $v;
    }
    if ($cols) { $args[] = $row['fileid']; vault_db()->prepare('UPDATE files SET ' . implode(',', $cols) . ' WHERE fileid=?')->execute($args); }
    vault_bump();
}

/**
 * Which folder names are customers and which are leads, asked of Printshop's own vault lists (its entity_kind
 * filter: a file with a customer is the customer's, one with only a lead the lead's). Kept in the index for
 * five minutes; if Printshop cannot be reached the last list stays in use.
 */
function ps_entity_kinds() {
    static $done = false;
    if ($done) return; $done = true;
    $db = vault_db();
    $db->exec('CREATE TABLE IF NOT EXISTS entity_kinds (name_lower TEXT PRIMARY KEY, kind TEXT NOT NULL)');
    if ((int)vault_meta('kinds_at') > time() - 300) return;
    $secret = getenv('PRINTSHOP_JWT_SECRET') ?: '';
    if (!$secret) return;
    $backend = rtrim(getenv('PRINTSHOP_INTERNAL_API') ?: 'http://decoinks_backend:8000/api', '/');
    $b64 = fn($v) => rtrim(strtr(base64_encode($v), '+/', '-_'), '=');
    $now = time();
    $hdr = $b64(json_encode(['alg' => 'HS256', 'typ' => 'JWT']));
    $pl = $b64(json_encode(['purpose' => 'design-studio-vault', 'user_id' => null, 'iat' => $now, 'exp' => $now + 120, 'aud' => 'decoinks-design-studio', 'iss' => 'decoinks-printshop']));
    $token = "$hdr.$pl." . $b64(hash_hmac('sha256', "$hdr.$pl", $secret, true));
    $names = [];
    foreach (['customer', 'lead'] as $kind) {
        $c = curl_init("$backend/artworks/studio/vault/facets?" . http_build_query(['token' => $token, 'entity_kind' => $kind]));
        curl_setopt_array($c, [CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 20]);
        $j = json_decode((string)curl_exec($c), true); curl_close($c);
        if (!isset($j['data']['customers']) || !is_array($j['data']['customers'])) { error_log("vault: entity kinds ($kind) unavailable"); return; }
        $names[$kind] = array_values(array_filter(array_map(fn($x) => mb_strtolower(trim((string)($x['name'] ?? ''))), $j['data']['customers'])));
    }
    $db->beginTransaction();
    $db->exec('DELETE FROM entity_kinds');
    $ins = $db->prepare('INSERT OR IGNORE INTO entity_kinds(name_lower, kind) VALUES(?, ?)');
    foreach (['customer', 'lead'] as $kind) foreach ($names[$kind] as $n) $ins->execute([$n, $kind]);
    $db->commit();
    vault_meta('kinds_at', time());
}

/** Printshop's row for one Nextcloud file, matched by path (its studio vault list, vault token). */
function printshop_row(array $r) {
    static $token = null;
    $backend = rtrim(getenv('PRINTSHOP_INTERNAL_API') ?: 'http://decoinks_backend:8000/api', '/');
    if ($token === null) {
        $secret = getenv('PRINTSHOP_JWT_SECRET') ?: '';
        if (!$secret) out('Printshop is not configured', 500);
        $b64 = fn($v) => rtrim(strtr(base64_encode($v), '+/', '-_'), '=');
        $now = time();
        $hdr = $b64(json_encode(['alg' => 'HS256', 'typ' => 'JWT']));
        $pl = $b64(json_encode(['purpose' => 'design-studio-vault', 'user_id' => null, 'iat' => $now, 'exp' => $now + 600, 'aud' => 'decoinks-design-studio', 'iss' => 'decoinks-printshop']));
        $token = "$hdr.$pl." . $b64(hash_hmac('sha256', "$hdr.$pl", $secret, true));
    }
    $c = curl_init("$backend/artworks/studio/vault?" . http_build_query(['token' => $token, 'search' => $r['file_name'], 'limit' => 60]));
    curl_setopt_array($c, [CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 20]);
    $j = json_decode((string)curl_exec($c), true); curl_close($c);
    foreach (($j['data']['rows'] ?? []) as $row) if (($row['path'] ?? '') === $r['path']) return $row;
    return null;
}

/** Thumbnail of a big image from the master copy the sync service made (vault_make_master); none yet → no preview. */
function big_image_thumb(array $r, $file, $w, $h) {
    $master = vault_master_path($r);
    if (!is_file($master)) return false;
    exec('vipsthumbnail ' . escapeshellarg($master) . " --size {$w}x{$h} --crop centre -o " . escapeshellarg($file . '.tmp.jpg') . '[Q=72] 2>&1', $o, $code);
    if (!is_file($file . '.tmp.jpg')) return false;
    rename($file . '.tmp.jpg', $file);
    file_put_contents($file . '.type', 'image/jpeg');
    return true;
}

try {
switch ($action) {
    case 'view': {
        [$rows, $total, $page, $limit] = list_rows($_GET, 10);
        out(['rows' => array_map('row_out', $rows), 'total' => $total, 'page' => $page, 'limit' => $limit]);
    }
    case 'stats': {
        $args = [];
        $where = where_for($_GET, $args, true);
        $sel = ['COUNT(*) AS total_assets'];
        foreach (CATEGORY_SQL as $k => $sql) $sel[] = "SUM(CASE WHEN $sql THEN 1 ELSE 0 END) AS cat_$k";
        $s = vault_db()->prepare('SELECT ' . implode(',', $sel) . " FROM files $where"); $s->execute($args);
        out(array_map('intval', $s->fetch() ?: []));
    }
    case 'facets': {
        $db = vault_db();
        $args = []; $q = $_GET; unset($q['entity_key'], $q['folder']);
        $where = where_for($q, $args);
        $s = $db->prepare("SELECT customer_folder AS key, MIN(entity_name) AS name, MIN(root) AS reference, COUNT(*) AS files, MAX(modified) AS last
            FROM files $where AND customer_folder <> '' GROUP BY customer_folder ORDER BY last DESC");
        $s->execute($args);
        $customers = array_map(fn($c) => ['key' => $c['key'], 'name' => $c['name'], 'reference' => $c['reference'], 'files' => (int)$c['files'], 'last_at' => iso($c['last'])], $s->fetchAll());
        $folders = [];
        if (!empty($_GET['entity_key'])) {
            $args2 = []; $q2 = $_GET; unset($q2['folder']);
            // Newest work first (owner, 22 Nov 2026), with the folder's last change for the dropdown.
            $s = $db->prepare('SELECT folder AS key, COUNT(*) AS files, MAX(modified) AS last FROM files ' . where_for($q2, $args2) . ' GROUP BY folder ORDER BY last DESC, folder');
            $s->execute($args2);
            $folders = array_map(fn($f) => ['key' => $f['key'], 'files' => (int)$f['files'], 'last_at' => iso($f['last'])], $s->fetchAll());
        }
        out(['customers' => $customers, 'folders' => $folders]);
    }
    case 'revision': {
        $ok = (int)vault_meta('sync_ok_at');
        out(['revision' => (string)(int)vault_meta('revision'), 'total' => (int)vault_db()->query('SELECT COUNT(*) FROM files')->fetchColumn(),
            'watching' => $ok > time() - 180, 'indexed_at' => iso(vault_meta('full_scan_at')), 'error' => vault_meta('sync_error') ?: null]);
    }
    case 'references': {
        $q = $_GET; $q['category'] = 'reference';
        [$rows, $total, $page, $limit] = list_rows($q, 5);
        out(['rows' => array_map('ref_out', $rows), 'total' => $total, 'page' => $page, 'limit' => $limit]);
    }
    case 'detail': {
        $r = file_row($_GET['id'] ?? 0);
        if (!$r['head_checked']) {
            try { vault_fill_headers([$r], 1); $r = file_row($r['fileid']); } catch (Throwable $e) { error_log('vault: header fill skipped: ' . $e->getMessage()); }
        }
        out(row_out($r));
    }
    case 'tree': {
        // One customer's own Nextcloud folders, read live, every folder and file in
        // them (the CRM lead panel's Vault). `folder` is the Leads 2.0 folder the CRM
        // keeps for the customer; `name` finds the PO folder (named by the person)
        // and, when the CRM has no folder, Leads 2.0 folders of that name.
        $folder = trim((string)($_GET['folder'] ?? ''));
        $name = trim((string)($_GET['name'] ?? ''));
        $ok = fn($s) => $s !== '' && $s !== '.' && $s !== '..' && strpbrk($s, "/\\\0") === false && mb_strlen($s) <= 200;
        if (!$ok($folder) && !$ok($name)) out('Give the customer folder or name', 400);
        $db = vault_db();
        $bases = [];
        if ($ok($folder)) $bases["Leads 2.0/$folder"] = 'folder';
        if ($ok($name)) {
            $s = $db->prepare("SELECT DISTINCT customer_folder FROM files WHERE root='PO' AND lower(customer_folder)=lower(?)");
            $s->execute([$name]);
            foreach ($s->fetchAll(PDO::FETCH_COLUMN) as $f) $bases["PO/$f"] = 'name';
        }
        $scan = (int)vault_meta('scan_id');
        $read = function ($base) use ($db, $scan) {
            $res = vault_request('PROPFIND', vault_dav_url($base) . '/', vault_propfind_body(), ['Depth: infinity', 'Content-Type: application/xml'], 90);
            if ($res['status'] === 404) return null;
            if ($res['status'] !== 207) out("Nextcloud did not answer for $base ({$res['status']})", 502);
            $dirs = []; $ids = []; $files = [];
            $other = $db->prepare('INSERT INTO other_files (fileid, path, file_name, ext, mime, size, etag, modified, width, height, seen_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(fileid) DO UPDATE SET path=excluded.path, file_name=excluded.file_name, ext=excluded.ext, mime=excluded.mime, size=excluded.size,
                etag=excluded.etag, modified=excluded.modified, width=excluded.width, height=excluded.height, seen_at=excluded.seen_at');
            $db->beginTransaction();
            vault_each_response((string)$res['body'], function ($f) use (&$dirs, &$ids, &$files, $base, $scan, $other) {
                $rel = ltrim(substr($f['path'], strlen($base)), '/');
                if (!empty($f['dir'])) { if ($rel !== '') $dirs[] = $rel; return; }
                if (vault_record($f)) { vault_upsert($f, $scan, true); $ids[] = (int)$f['fileid']; return; }   // what Nextcloud has now, in the index too
                // Not a vault file (documents, invoices, quotes): listed, previewed and downloadable, nothing more.
                $name = basename($f['path']); $parts = explode('/', $f['path']);
                $other->execute([(int)$f['fileid'], $f['path'], $name, strtolower(pathinfo($name, PATHINFO_EXTENSION)), $f['mime'], (int)$f['size'],
                    trim((string)$f['etag'], '"'), (int)$f['modified'], $f['width'], $f['height'], time()]);
                $files[] = ['id' => (string)$f['fileid'], 'file_name' => $name, 'path' => $f['path'], 'folder' => vault_folder($f['path']), 'root' => $parts[0],
                    'entity_key' => $parts[1] ?? '', 'entity_name' => vault_entity_name($parts[1] ?? ''), 'lifecycle_code' => null, 'asset_type' => 'document',
                    'status' => null, 'mime_type' => $f['mime'], 'file_size_bytes' => (int)$f['size'], 'source_modified_at' => iso($f['modified']),
                    'created_at' => iso($f['modified']), 'preview_key' => trim((string)$f['etag'], '"'), 'width_px' => $f['width'], 'height_px' => $f['height'],
                    'kind' => 'other', 'source' => 'nextcloud', 'rel' => $rel, 'is_thumb' => false, 'other' => true];
            }, false, true);
            $db->commit();
            foreach (array_chunk($ids, 400) as $chunk) {
                $s = $db->prepare('SELECT * FROM files WHERE fileid IN (' . implode(',', array_fill(0, count($chunk), '?')) . ')');
                $s->execute($chunk);
                foreach ($s->fetchAll() as $r) $files[] = row_out($r) + ['rel' => ltrim(substr($r['path'], strlen($base)), '/'), 'is_thumb' => (int)$r['is_thumb'] === 1];
            }
            sort($dirs, SORT_NATURAL | SORT_FLAG_CASE);
            return ['folders' => $dirs, 'files' => $files];
        };
        $out = [];
        foreach ($bases as $base => $how) {
            $t = $read($base);
            if ($t === null) continue;
            [$root, $key] = explode('/', $base, 2);
            $out[] = ['root' => $root, 'base' => $base, 'key' => $key, 'matched_by' => $how] + $t;
        }
        // No Leads 2.0 folder under the CRM's name for it: the person's own folders, by name.
        if ($ok($name) && !array_filter($out, fn($b) => $b['root'] === 'Leads 2.0')) {
            $s = $db->prepare("SELECT DISTINCT customer_folder FROM files WHERE root='Leads 2.0' AND lower(entity_name)=lower(?) LIMIT 5");
            $s->execute([preg_replace('/\s+/', ' ', $name)]);
            foreach ($s->fetchAll(PDO::FETCH_COLUMN) as $f) {
                if (isset($bases["Leads 2.0/$f"])) continue;
                if ($t = $read("Leads 2.0/$f")) $out[] = ['root' => 'Leads 2.0', 'base' => "Leads 2.0/$f", 'key' => $f, 'matched_by' => 'name'] + $t;
            }
        }
        usort($out, fn($a, $b) => strcmp($a['root'], $b['root']));   // Leads 2.0 before PO
        out(['bases' => $out, 'nextcloud' => rtrim(vault_config()['url'] ?? '', '/')]);
    }
    case 'links': {
        $r = file_row($_GET['id'] ?? 0);
        $pick = function (array $lcs) use ($r) {
            if (!$r['artwork_code']) return null;
            $s = vault_db()->prepare('SELECT fileid, artwork_code, lifecycle FROM files WHERE artwork_code=? AND lifecycle IN (' . implode(',', array_fill(0, count($lcs), '?')) . ')
                AND fileid<>? AND is_thumb=0 ORDER BY version DESC, modified DESC LIMIT 1');
            $s->execute(array_merge([$r['artwork_code']], $lcs, [$r['fileid']]));
            $x = $s->fetch();
            return $x ? ['id' => (string)$x['fileid'], 'code' => $x['artwork_code'] . '-' . $x['lifecycle']] : null;
        };
        out(['reference' => $pick(['SRC', 'REF']), 'working' => $pick(['WRK']), 'final' => $pick(['FNLA', 'FNL']), 'sales_order' => null, 'orders' => []]);
    }
    case 'head': {
        $r = file_row($_GET['id'] ?? 0);
        vault_fill_headers([array_merge($r, ['head_checked' => 0])], 1);
        out(row_out(file_row($r['fileid'])));
    }
    case 'thumb': {
        $r = any_row($_GET['id'] ?? 0);
        $w = max(16, min(1024, (int)($_GET['w'] ?? 320))); $h = max(16, min(1024, (int)($_GET['h'] ?? 240)));
        $etag = '"' . $r['fileid'] . '-' . $r['etag'] . "-{$w}x{$h}\"";
        header('ETag: ' . $etag);
        header('Cache-Control: private, max-age=604800, immutable');
        if (($_SERVER['HTTP_IF_NONE_MATCH'] ?? '') === $etag) { http_response_code(304); exit; }
        $dir = vault_config()['dir'] . '/thumbs';
        if (!is_dir($dir)) @mkdir($dir, 0770, true);
        $file = $dir . '/' . $r['fileid'] . '-' . preg_replace('/\W/', '', $r['etag']) . "-{$w}x{$h}";
        if (!is_file($file)) {
            $res = vault_request('GET', vault_config()['url'] . "/index.php/core/preview?fileId={$r['fileid']}&x=$w&y=$h&a=1&mode=cover", null, [], 20);
            if ($res['status'] === 200 && strpos((string)$res['type'], 'image/') === 0) {
                file_put_contents($file . '.tmp', $res['body']); rename($file . '.tmp', $file);
                file_put_contents($file . '.type', $res['type']);
            } elseif (!vault_is_image_row($r) || !big_image_thumb($r, $file, $w, $h)) {
                // The file is there; it just has no preview (yet). 204, not 404: a 404 means the file is gone.
                header_remove('ETag'); header('Cache-Control: no-store'); http_response_code(204); exit;
            }
        }
        header('Content-Type: ' . (@file_get_contents($file . '.type') ?: 'image/png'));
        header('Content-Length: ' . filesize($file));
        readfile($file);
        exit;
    }
    case 'content': {
        $r = any_row($_GET['id'] ?? 0);
        // Streamed through as it arrives, so the first bytes (the header) reach the browser at once.
        $cfg = vault_config();
        $c = curl_init(vault_dav_url($r['path']));
        $started = false;
        curl_setopt_array($c, [CURLOPT_USERPWD => $cfg['auth'], CURLOPT_CONNECTTIMEOUT => 10, CURLOPT_TIMEOUT => 600,
            CURLOPT_HEADERFUNCTION => function ($c, $line) { return strlen($line); },
            CURLOPT_WRITEFUNCTION => function ($c, $chunk) use (&$started, $r) {
                if (!$started) {
                    $code = curl_getinfo($c, CURLINFO_RESPONSE_CODE);
                    if ($code !== 200) return 0;
                    $started = true;
                    header('Content-Type: ' . ($r['mime'] ?: 'application/octet-stream'));
                    if ($r['size']) header('Content-Length: ' . $r['size']);
                    header('Content-Disposition: inline; filename="' . str_replace('"', '', $r['file_name']) . '"');
                    header('Cache-Control: private, no-store');
                }
                echo $chunk; flush();
                return strlen($chunk);
            }]);
        curl_exec($c);
        $code = curl_getinfo($c, CURLINFO_RESPONSE_CODE);
        curl_close($c);
        if (!$started) {
            if ($code === 404) {
                vault_db()->prepare('DELETE FROM ' . (empty($r['other']) ? 'files' : 'other_files') . ' WHERE fileid=?')->execute([$r['fileid']]);
                vault_bump(); out('File not found in Nextcloud', 404);
            }
            out('Nextcloud did not send the file', 502);
        }
        exit;
    }
    case 'export': {
        $q = $_GET; $q['limit'] = 100;
        $args = []; $where = where_for($q, $args);
        $s = vault_db()->prepare("SELECT * FROM files $where ORDER BY modified DESC LIMIT 20000"); $s->execute($args);
        header('Content-Type: text/csv; charset=utf-8');
        header('Content-Disposition: attachment; filename="artwork-vault-' . date('Y-m-d') . '.csv"');
        $o = fopen('php://output', 'w');
        fwrite($o, "\xEF\xBB\xBF");
        fputcsv($o, ['Date Modified', 'Lead / Customer', 'Artwork ID', 'Lifecycle', 'File Name', 'Folder', 'Path', 'Status', 'Production Ready', 'QA', 'Width', 'Height', 'DPI', 'Size (bytes)']);
        while ($r = $s->fetch()) {
            $x = row_out($r);
            fputcsv($o, [$x['source_modified_at'], $x['entity_name'], $r['artwork_code'] ? $r['artwork_code'] . '-' . $r['lifecycle'] : '', $r['lifecycle'], $r['file_name'], $r['folder'], $r['path'],
                $x['status'], $x['production_ready'] ? 'Yes' : 'No', $x['qa_approved'] ? 'Yes' : 'No', $r['width'], $r['height'], $r['dpi'], $r['size']]);
        }
        exit;
    }

    // ── Writes: onto the Nextcloud file itself ─────────────────────────────
    case 'details': {
        need_method('PUT');
        $r = file_row($_GET['id'] ?? 0);
        $b = body(); $props = [];
        foreach (['artwork_name' => 150, 'garment' => 60, 'garment_color' => 60, 'view_side' => 30] as $k => $max)
            if (array_key_exists($k, $b)) $props[$k] = mb_substr(trim((string)$b[$k]), 0, $max);
        foreach (['designs' => [100000, true], 'qty' => [1000000, true], 'utilization_pct' => [100, false]] as $k => [$max, $whole]) {
            if (!array_key_exists($k, $b)) continue;
            $v = trim(str_replace('%', '', (string)$b[$k]));
            if ($v === '') { $props[$k] = null; continue; }
            if (!is_numeric($v) || $v < 0 || $v > $max) out(str_replace('_', ' ', $k) . " must be a number from 0 to $max", 400);
            $props[$k] = $whole ? (string)round($v) : (string)(round($v * 100) / 100);
        }
        if (!$props) out('Nothing to save', 400);
        save_props($r, $props);
        out(row_out(file_row($r['fileid'])));
    }
    case 'final': {
        need_method('POST');
        $updated = 0; $ids = ids_from(body());
        foreach ($ids as $id) {
            $s = vault_db()->prepare("SELECT * FROM files WHERE fileid=? AND lifecycle IN ('WRK','FNL') AND NOT " . PROD . " AND " . EFFECTIVE_STATUS . " <> 'Archived'");
            $s->execute([$id]);
            if (!($r = $s->fetch())) continue;
            save_props($r, ['final' => '1', 'status' => null]);
            $updated++;
        }
        out(['updated' => $updated, 'skipped' => count($ids) - $updated]);
    }
    case 'move': {
        need_method('POST');
        $targets = ['design' => 'Sent to Design Studio', 'ai' => 'Sent to AI Studio', 'smart' => 'Sent to Smart Studio', 'output' => 'Ready to Send'];
        $b = body();
        if (!isset($targets[$b['target'] ?? ''])) out('Sales orders are not kept in Nextcloud; this move is not available here', 400);
        $r = file_row($_GET['id'] ?? 0);
        $was = row_out($r)['status'];
        save_props($r, ['status' => $targets[$b['target']]]);
        out(['id' => (string)$r['fileid'], 'status' => $targets[$b['target']], 'previous_status' => $was]);
    }
    case 'bulk': {
        need_method('PATCH');
        $b = body(); $ids = ids_from($b); $props = [];
        if (!empty($b['status'])) $props['status'] = mb_substr((string)$b['status'], 0, 60);
        if (array_key_exists('qa_approved', $b)) $props['qa'] = $b['qa_approved'] ? '1' : null;
        if (!$props) out('Nothing to change', 400);
        $n = 0;
        foreach ($ids as $id) { save_props(file_row($id), $props); $n++; }
        out(['updated' => $n]);
    }
    case 'relabel': {
        // Vault editing mode (CRM, owner 30 Nov 2026): the stage IS the name's type code, so
        // marking a file renames it in Nextcloud, in its own folder. Overwrite is refused; a
        // name that is not AW-<CLIENT>-<NNNN>-<TYPE> is skipped and left exactly as it is.
        need_method('POST');
        $b = body();
        $code = strtoupper(trim((string)($b['code'] ?? '')));
        if (!in_array($code, ['SRC', 'REF', 'WRK', 'FNL', 'FNLA', 'MOCK'], true)) out('Choose SRC, REF, WRK, FNL, FNLA or MOCK', 400);
        $files = []; $skipped = [];
        foreach (ids_from($b) as $id) {
            $s = vault_db()->prepare('SELECT * FROM files WHERE fileid=?'); $s->execute([$id]);
            if (!($r = $s->fetch())) { $skipped[] = ['id' => (string)$id, 'reason' => 'Not in the vault']; continue; }
            $name = (string)$r['file_name'];
            if ($r['kind'] === 'text') { $skipped[] = ['id' => (string)$id, 'file_name' => $name, 'reason' => 'A written reference stays REF']; continue; }
            if (!preg_match('/^(.*?AW-[A-Z0-9]+-[0-9]{4,6}-)(' . TYPE_CODES . ')(?=[^A-Za-z]|$)/i', $name, $m)) {
                $skipped[] = ['id' => (string)$id, 'file_name' => $name, 'reason' => 'Name is not AW-<CLIENT>-<NNNN>-<TYPE>']; continue;
            }
            $was = strtoupper($m[2]);
            if ($was === $code) { $skipped[] = ['id' => (string)$id, 'file_name' => $name, 'reason' => "Already $code"]; continue; }
            $newName = $m[1] . $code . substr($name, strlen($m[0]));
            $dir = substr($r['path'], 0, strrpos($r['path'], '/'));
            $to = "$dir/$newName";
            $res = vault_request('MOVE', vault_dav_url($r['path']), null, ['Destination: ' . vault_dav_url($to), 'Overwrite: F'], 60);
            if ($res['status'] === 412) { $skipped[] = ['id' => (string)$id, 'file_name' => $name, 'reason' => "$newName already exists in that folder"]; continue; }
            if ($res['status'] === 404) { $skipped[] = ['id' => (string)$id, 'file_name' => $name, 'reason' => 'The file is no longer in Nextcloud']; continue; }
            if (!in_array($res['status'], [201, 204], true)) { $skipped[] = ['id' => (string)$id, 'file_name' => $name, 'reason' => "Nextcloud answered {$res['status']}"]; continue; }
            // Same fileid, new path: re-read it (with its dk: properties) so the row moves, not duplicates.
            $pf = vault_request('PROPFIND', vault_dav_url($to), vault_propfind_body(), ['Depth: 0', 'Content-Type: application/xml'], 30);
            $seen = false;
            if ($pf['status'] === 207) vault_each_response((string)$pf['body'], function ($f) use (&$seen) { vault_upsert($f, (int)vault_meta('scan_id'), true); $seen = true; });
            if (!$seen) {
                $rec = vault_record(['fileid' => $r['fileid'], 'path' => $to, 'mime' => $r['mime'], 'size' => $r['size'], 'etag' => $r['etag'], 'modified' => $r['modified'], 'width' => $r['width'], 'height' => $r['height']]);
                if ($rec) vault_db()->prepare('UPDATE files SET path=?, file_name=?, lifecycle=?, artwork_code=?, asset_type=?, status_base=?, production_base=?, version=? WHERE fileid=?')
                    ->execute([$rec['path'], $rec['file_name'], $rec['lifecycle'], $rec['artwork_code'], $rec['asset_type'], $rec['status_base'], $rec['production_base'], $rec['version'], $r['fileid']]);
            }
            $files[] = ['id' => (string)$r['fileid'], 'from' => $name, 'to' => $newName, 'from_code' => $was, 'code' => $code, 'path_from' => $r['path'], 'path_to' => $to];
        }
        if ($files) vault_bump();
        out(['updated' => count($files), 'skipped_count' => count($skipped), 'files' => $files, 'skipped' => $skipped]);
    }
    case 'delete': {
        // Vault editing mode (CRM, owner 30 Nov 2026): delete for good from Leads 2.0 / the vault. Nextcloud's own
        // trash bin keeps the file (Deleted files) for its retention period. The CRM bridge lets only admins call it.
        need_method('POST');
        $deleted = []; $failed = [];
        foreach (ids_from(body()) as $id) {
            $s = vault_db()->prepare('SELECT * FROM files WHERE fileid=?'); $s->execute([$id]);
            if (!($r = $s->fetch())) { $failed[] = ['id' => (string)$id, 'error' => 'Not in the vault']; continue; }
            $res = vault_request('DELETE', vault_dav_url($r['path']), null, [], 60);
            if (in_array($res['status'], [204, 200, 404], true)) {
                vault_db()->prepare('DELETE FROM files WHERE fileid=?')->execute([$id]);
                $deleted[] = ['id' => (string)$id, 'file_name' => $r['file_name'], 'path' => $r['path']];
            } else $failed[] = ['id' => (string)$id, 'file_name' => $r['file_name'], 'error' => "Nextcloud answered {$res['status']}"];
        }
        if ($deleted) vault_bump();
        out(['deleted_count' => count($deleted), 'failed_count' => count($failed), 'deleted' => $deleted, 'failed' => $failed]);
    }
    case 'ref_save': {
        need_method('PUT');
        $b = body();
        $r = file_row($b['asset_id'] ?? $b['ref_id'] ?? 0);
        $types = $r['kind'] === 'text' ? ['text', 'design_request'] : ['image', 'mockup', 'text_image'];
        if (isset($b['ref_type']) && !in_array($b['ref_type'], $types, true)) out('That reference type does not fit this reference', 400);
        $props = ['ref_summary' => mb_substr(trim((string)($b['summary'] ?? '')), 0, 300), 'ref_text' => mb_substr(trim((string)($b['customer_text'] ?? '')), 0, 4000),
            'ref_themes' => implode(', ', array_slice(array_filter(array_map('trim', is_array($b['themes'] ?? null) ? $b['themes'] : explode(',', (string)($b['themes'] ?? '')))), 0, 20))];
        if (isset($b['ref_type'])) $props['ref_type'] = $b['ref_type'];
        save_props($r, $props);
        out(['id' => (string)$r['fileid']]);
    }
    case 'ref_move': {
        need_method('POST');
        $r = file_row($_GET['id'] ?? 0);
        $was = row_out($r)['status'];
        save_props($r, ['status' => 'Sent to AI Studio']);
        out(['id' => (string)$r['fileid'], 'status' => 'Sent to AI Studio', 'previous_status' => $was]);
    }
    case 'ref_create': {
        need_method('POST');
        $b = body();
        $key = (string)($b['entity_key'] ?? '');
        $text = mb_substr(trim((string)($b['customer_text'] ?? '')), 0, 4000);
        $summary = mb_substr(trim((string)($b['summary'] ?? '')), 0, 300);
        if ($key === '') out('Choose the customer', 400);
        if ($text === '' && $summary === '') out('Write what the customer asked for', 400);
        $db = vault_db();
        // The customer's own folder, and its references folder as it is spelled there.
        $s = $db->prepare("SELECT root, path, folder FROM files WHERE customer_folder=? ORDER BY (root='Leads 2.0') DESC, modified DESC");
        $s->execute([$key]);
        $rows = $s->fetchAll();
        if (!$rows) out('That customer has no folder in Nextcloud', 404);
        $base = $rows[0]['root'] . '/' . $key;
        $refDir = 'references';
        foreach ($rows as $x) if ($x['folder'] === 'references' && strpos($x['path'], $x['root'] . '/' . $key . '/') === 0) { $refDir = explode('/', $x['path'])[2]; break; }
        $mk = vault_request('MKCOL', vault_dav_url("$base/$refDir"));
        if (!in_array($mk['status'], [201, 405], true)) out("Could not open the customer's references folder ({$mk['status']})", 502);
        $max = 0;
        foreach ($db->query("SELECT file_name FROM files WHERE kind='text'")->fetchAll(PDO::FETCH_COLUMN) as $n) if (preg_match('/^REF-(\d{6})/i', $n, $m)) $max = max($max, (int)$m[1]);
        $type = ($b['ref_type'] ?? '') === 'design_request' ? 'design_request' : 'text';
        for ($i = 1; $i <= 20; $i++) {
            $code = 'REF-' . str_pad((string)($max + $i), 6, '0', STR_PAD_LEFT);
            $path = "$base/$refDir/$code.txt";
            $put = vault_request('PUT', vault_dav_url($path), ($summary ? "$summary\n\n" : '') . $text, ['If-None-Match: *', 'Content-Type: text/plain; charset=utf-8'], 30);
            if ($put['status'] === 412) continue;
            if (!in_array($put['status'], [201, 204], true)) out("Nextcloud did not take the reference ({$put['status']})", 502);
            $themes = implode(', ', array_filter(array_map('trim', explode(',', (string)($b['themes'] ?? '')))));
            vault_proppatch($path, ['ref_type' => $type, 'ref_summary' => $summary, 'ref_text' => $text, 'ref_themes' => $themes]);
            $pf = vault_request('PROPFIND', vault_dav_url($path), vault_propfind_body(), ['Depth: 0', 'Content-Type: application/xml'], 30);
            vault_each_response((string)$pf['body'], function ($f) { vault_upsert($f, (int)vault_meta('scan_id'), true); });
            vault_bump();
            out(['id' => null, 'reference_code' => $code, 'path' => $path]);
        }
        out('Could not find a free reference number', 409);
    }
    case 'trash': {
        need_method('POST');
        // The same bin Printshop files into: Trash/<customer folder>/<YYYY-MM>/.
        $month = date('Y-m'); $trashed = []; $failed = [];
        foreach (ids_from(body()) as $id) {
            $s = vault_db()->prepare('SELECT * FROM files WHERE fileid=?'); $s->execute([$id]);
            if (!($r = $s->fetch())) { $failed[] = ['id' => (string)$id, 'error' => 'Not in the vault']; continue; }
            $parts = explode('/', $r['path']);
            $seg = trim(str_replace(['\\', "\0"], '_', $parts[1] ?? $parts[0] ?? 'Unsorted')) ?: 'Unsorted';
            foreach (['Trash', "Trash/$seg", "Trash/$seg/$month"] as $d) vault_request('MKCOL', vault_dav_url($d));
            $done = null;
            for ($n = 1; $n <= 50 && !$done; $n++) {
                $name = $n === 1 ? $r['file_name'] : preg_replace('/(\.[^.]*)?$/', " ($n)$1", $r['file_name'], 1);
                $res = vault_request('MOVE', vault_dav_url($r['path']), null, ['Destination: ' . vault_dav_url("Trash/$seg/$month/$name"), 'Overwrite: F'], 60);
                if (in_array($res['status'], [201, 204], true) || $res['status'] === 404) $done = $res['status'] === 404 ? 'gone' : "Trash/$seg/$month/$name";
                elseif ($res['status'] !== 412) { $failed[] = ['id' => (string)$id, 'error' => "Nextcloud answered {$res['status']}"]; break; }
            }
            if ($done) { vault_db()->prepare('DELETE FROM files WHERE fileid=?')->execute([$id]); $trashed[] = ['id' => (string)$id, 'file_name' => $r['file_name'], 'trashed_path' => $done === 'gone' ? null : $done]; }
        }
        if ($trashed) vault_bump();
        out(['trashed_count' => count($trashed), 'failed_count' => count($failed), 'trashed' => $trashed, 'failed' => $failed]);
    }

    // ── Printshop's own keys, for the flows that still go through it ──────────
    // ps_ids: a file's Printshop asset id (editor save-back, Task Management).
    // ps_entity: Printshop's customer key for a customer folder (upload, pieces).
    case 'ps_ids': {
        $ids = array_slice(array_values(array_filter(array_map('intval', explode(',', (string)($_GET['ids'] ?? ''))))), 0, 60);
        $map = [];
        foreach ($ids as $id) {
            $s = vault_db()->prepare('SELECT path, file_name FROM files WHERE fileid=?'); $s->execute([$id]);
            if (($r = $s->fetch()) && ($row = printshop_row($r))) $map[(string)$id] = $row['id'];
        }
        out($map);
    }
    case 'ps_entity': {
        $s = vault_db()->prepare('SELECT path, file_name FROM files WHERE customer_folder=? AND is_thumb=0 ORDER BY modified DESC LIMIT 5');
        $s->execute([(string)($_GET['entity_key'] ?? '')]);
        foreach ($s->fetchAll() as $r) if (($row = printshop_row($r)) && !empty($row['entity_key'])) out(['entity_key' => $row['entity_key']]);
        out('Printshop has not indexed this customer yet', 404);
    }
    default:
        out('Unknown action', 404);
}
} catch (Throwable $e) {
    error_log("vault: action $action failed: " . get_class($e) . ': ' . $e->getMessage());
    out($e->getMessage() ?: 'The vault could not do that', 502);
}
