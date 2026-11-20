<?php
/**
 * Design Studio Vault, read straight from Nextcloud (2026-11-20).
 *
 * The studio keeps its own index of the Nextcloud files under the watched roots
 * (NEXTCLOUD_WATCH_FOLDERS, "Leads 2.0,PO") in a private SQLite file, kept fresh
 * by api/vault/sync.php. Every fact on screen comes from Nextcloud: the file's
 * path, name, size, date, type, pixel size (Nextcloud's own photo metadata) and,
 * read from the file's header on demand, its resolution and transparency.
 *
 * What staff change here (design name, garment, colour, view, gang sheet facts,
 * status, Mark as Final, reference briefs) is written onto the file itself as
 * WebDAV properties in the "dk:" namespace, so it lives in Nextcloud too; the
 * index only mirrors it. Word-only reference briefs are small .txt files in the
 * customer's references folder.
 *
 * Classification (lifecycle code, type, status, production flag) is a port of
 * Printshop's artwork-vault.service.js so both apps read a file the same way.
 */

const DK_NS = 'https://decoinks.com/ns/vault';
const DK_PROPS = ['status', 'final', 'qa', 'artwork_name', 'garment', 'garment_color', 'view_side', 'designs', 'qty', 'utilization_pct',
    'ref_type', 'ref_summary', 'ref_themes', 'ref_text'];

function vault_config() {
    static $cfg = null;
    if ($cfg) return $cfg;
    $url = rtrim(trim(getenv('NEXTCLOUD_URL') ?: ''), '/');
    $user = trim(getenv('NEXTCLOUD_USER') ?: '');
    $pass = trim(getenv('NEXTCLOUD_APP_PASSWORD') ?: '');
    $roots = array_values(array_filter(array_map(fn($r) => trim($r, " /"), explode(',', getenv('NEXTCLOUD_WATCH_FOLDERS') ?: 'Leads 2.0,PO'))));
    $cfg = [
        'url' => $url, 'user' => $user, 'auth' => "$user:$pass",
        'dav' => $url . '/remote.php/dav/files/' . rawurlencode($user),
        'roots' => $roots,
        'dir' => getenv('VAULT_INDEX_DIR') ?: '/var/lib/dtf-vault',
        'configured' => $url && $user && $pass,
    ];
    return $cfg;
}

// ── Index ───────────────────────────────────────────────────────────────────
function vault_db() {
    static $db = null;
    if ($db) return $db;
    $cfg = vault_config();
    if (!is_dir($cfg['dir'])) @mkdir($cfg['dir'], 0770, true);
    $db = new PDO('sqlite:' . $cfg['dir'] . '/index.sqlite');
    $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
    $db->setAttribute(PDO::ATTR_DEFAULT_FETCH_MODE, PDO::FETCH_ASSOC);
    $db->exec('PRAGMA busy_timeout = 8000');
    $db->exec('PRAGMA journal_mode = WAL');
    $db->exec('PRAGMA synchronous = NORMAL');
    $db->exec("CREATE TABLE IF NOT EXISTS files (
        fileid INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, root TEXT, customer_folder TEXT, entity_name TEXT, folder TEXT,
        file_name TEXT NOT NULL, ext TEXT, mime TEXT, size INTEGER DEFAULT 0, etag TEXT, modified INTEGER DEFAULT 0,
        width INTEGER, height INTEGER, dpi INTEGER, alpha INTEGER, head_checked INTEGER DEFAULT 0,
        lifecycle TEXT, kind TEXT DEFAULT 'file', artwork_code TEXT, asset_number INTEGER, asset_type TEXT, status_base TEXT,
        production_base INTEGER DEFAULT 0, order_type TEXT, version INTEGER DEFAULT 1, is_thumb INTEGER DEFAULT 0, seen_scan INTEGER DEFAULT 0,
        p_status TEXT, p_final INTEGER, p_qa INTEGER, p_artwork_name TEXT, p_garment TEXT, p_garment_color TEXT, p_view_side TEXT,
        p_designs INTEGER, p_qty INTEGER, p_utilization_pct REAL, p_ref_type TEXT, p_ref_summary TEXT, p_ref_themes TEXT, ref_text TEXT
    )");
    $db->exec('CREATE INDEX IF NOT EXISTS files_modified ON files(modified)');
    $db->exec('CREATE INDEX IF NOT EXISTS files_customer ON files(customer_folder)');
    $db->exec('CREATE INDEX IF NOT EXISTS files_lifecycle ON files(lifecycle)');
    $db->exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)');
    // Files the vault does not classify (documents, invoices, quotes folders) but a
    // customer's folder view still lists: kept apart so no vault count changes.
    $db->exec('CREATE TABLE IF NOT EXISTS other_files (fileid INTEGER PRIMARY KEY, path TEXT NOT NULL, file_name TEXT, ext TEXT, mime TEXT,
        size INTEGER DEFAULT 0, etag TEXT, modified INTEGER DEFAULT 0, width INTEGER, height INTEGER, seen_at INTEGER)');
    return $db;
}
function vault_meta($k, $v = null) {
    $db = vault_db();
    if ($v === null) { $s = $db->prepare('SELECT v FROM meta WHERE k=?'); $s->execute([$k]); $r = $s->fetchColumn(); return $r === false ? null : $r; }
    $db->prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v')->execute([$k, (string)$v]);
}
/** The live cursor: any change to the index moves it. */
function vault_bump() { vault_meta('revision', (int)vault_meta('revision') + 1); }

// ── Classification (ported from Printshop artwork-vault.service.js) ────────
const TYPE_CODES = 'FNLA|SRC|REF|WRK|MOCK|OUT|FNL|GS|MU';
function vault_named_code($name) {
    if (preg_match('/(AW-[A-Z0-9]+-[0-9]{4})-(' . TYPE_CODES . ')(?:[^A-Z]|$)/i', $name, $m)) return $m;
    if (preg_match('/(AW-[A-Z0-9]+-[0-9]{4,6})-(' . TYPE_CODES . ')(?:[^A-Z]|$)/i', $name, $m)) return $m;
    return null;
}
function vault_lifecycle($path, $name) {
    if (preg_match('#(^|/)(documents?|invoices?|quotes?)(/|$)#i', $path)) return null;
    if (vault_is_text_ref($path, $name)) return 'REF';
    if ($m = vault_named_code($name)) return strtoupper($m[2]);
    if (preg_match('#(^|/)(references?|refs?)(/|$)#i', $path)) return 'SRC';
    if (preg_match('#(^|/)(artworks?|working|versions?)(/|$)#i', $path)) return 'WRK';
    if (preg_match('#(^|/)(mockups?)(/|$)#i', $path)) return 'MOCK';
    if (preg_match('#(^|/)(sent|outgoing)(/|$)#i', $path)) return 'OUT';
    if (preg_match('#(^|/)gangsheets?(/|$)#i', $path)) return 'GS';
    if (preg_match('#(^|/)(finals?|production)(/|$)#i', $path)) return 'FNL';
    return 'WRK';
}
/** A brief that is only words, kept as references/REF-000123 ….txt (made by "New Reference"). */
function vault_is_text_ref($path, $name) {
    return (bool)preg_match('/^REF-\d{6}\b.*\.txt$/i', $name) && preg_match('#(^|/)references?(/|$)#i', $path);
}
function vault_artwork_code($name) {
    $m = vault_named_code($name);
    if (!$m) return null;
    return preg_replace_callback('/-([0-9]{4,6})$/', fn($x) => '-' . str_pad((string)(int)$x[1], 4, '0', STR_PAD_LEFT), strtoupper($m[1]));
}
function vault_type($lc) {
    return ['SRC' => 'reference', 'REF' => 'reference', 'WRK' => 'artwork', 'MOCK' => 'mockup', 'MU' => 'mockup', 'OUT' => 'sent',
        'FNL' => 'artwork', 'FNLA' => 'artwork', 'GS' => 'gangsheet'][$lc] ?? null;
}
function vault_status_base($lc) {
    return ['SRC' => 'Source Received', 'REF' => 'Reference Received', 'WRK' => 'In Design', 'MOCK' => 'Mockup Ready', 'MU' => 'Mockup Ready',
        'OUT' => 'Sent to Customer', 'FNL' => 'Pending Approval', 'FNLA' => 'Approved', 'GS' => 'Production Ready'][$lc] ?? 'In Design';
}
function vault_order_type($path) {
    $t = strtolower($path);
    if (preg_match('/gang[ _-]?sheets?/', $t)) return 'gangsheet';
    if (preg_match('#(^|[/ _-])(dtf|transfers?)([/ _-]|$)#', $t)) return 'dtf';
    if (preg_match('/apparel|custom[ _-]?(shirts?|hoodies?)|t[ _-]?shirts?/', $t)) return 'apparel';
    return null;
}
function vault_version($name) {
    if (preg_match('/-(?:' . TYPE_CODES . ')([0-9]{1,3})(?:[^0-9]|$)/i', $name, $m)) return max(1, (int)$m[1]);
    if (preg_match('/(?:^|[^a-z0-9])v(?:ersion)?[ _-]?(\d+)(?:[^0-9]|$)/i', $name, $m)) return max(1, (int)$m[1]);
    return 1;
}
/** The tab a designer clicks: the first folder inside the customer folder, case and plural folded. */
function vault_folder($path) {
    $parts = explode('/', $path);
    $raw = count($parts) > 3 ? $parts[2] : '(root)';
    foreach ([['/^artworks?$/i', 'Artworks'], ['/^references?$/i', 'references'], ['/^mock-?ups?$/i', 'Mockups'], ['/^gang-?sheets?$/i', 'Gangsheets'],
        ['/^documents?$/i', 'Documents'], ['/^combos?$/i', 'Combos']] as [$re, $label]) if (preg_match($re, $raw)) return $label;
    return $raw;
}
/** "261120_Rosangel_Chacon" → "Rosangel Chacon": the folder's own words, without its date stamp. */
function vault_entity_name($customerFolder) {
    $n = preg_replace('/^\d{4,8}[_ -]+/', '', (string)$customerFolder);
    return trim(preg_replace('/[_]+/', ' ', $n)) ?: $customerFolder;
}
function vault_is_thumb($path, $name) {
    return (bool)(stripos($path, '/Thumbnails/') !== false || stripos($name, '-THUMB') !== false || $name === '_meta.json');
}
/** An index row from what Nextcloud says about one file; null when Printshop would not index it either. */
function vault_record(array $f) {
    $path = $f['path']; $name = basename($path);
    $lc = vault_lifecycle($path, $name);
    if (!$lc || $name === '') return null;
    $parts = explode('/', $path);
    $customer = $parts[1] ?? '';
    $code = vault_artwork_code($name);
    return [
        'fileid' => (int)$f['fileid'], 'path' => $path, 'root' => $parts[0], 'customer_folder' => count($parts) > 2 ? $customer : '',
        'entity_name' => count($parts) > 2 ? vault_entity_name($customer) : '', 'folder' => vault_folder($path),
        'file_name' => $name, 'ext' => strtolower(pathinfo($name, PATHINFO_EXTENSION)), 'mime' => $f['mime'] ?? null,
        'size' => (int)($f['size'] ?? 0), 'etag' => trim((string)($f['etag'] ?? ''), '"'), 'modified' => (int)($f['modified'] ?? 0),
        'width' => $f['width'] ?? null, 'height' => $f['height'] ?? null,
        'lifecycle' => $lc, 'kind' => vault_is_text_ref($path, $name) ? 'text' : 'file', 'artwork_code' => $code,
        'asset_number' => $code && preg_match('/-(\d{4})$/', $code, $m) ? (int)$m[1] : null,
        'asset_type' => vault_type($lc), 'status_base' => vault_status_base($lc), 'production_base' => in_array($lc, ['FNLA', 'GS'], true) ? 1 : 0,
        'order_type' => vault_order_type($path), 'version' => vault_version($name), 'is_thumb' => vault_is_thumb($path, $name) ? 1 : 0,
    ];
}

// ── WebDAV ──────────────────────────────────────────────────────────────────
function vault_request($method, $url, $body = null, array $headers = [], $timeout = 60, $sink = null) {
    $cfg = vault_config();
    $c = curl_init($url);
    $opts = [CURLOPT_CUSTOMREQUEST => $method, CURLOPT_USERPWD => $cfg['auth'], CURLOPT_HTTPHEADER => $headers,
        CURLOPT_CONNECTTIMEOUT => 10, CURLOPT_TIMEOUT => $timeout, CURLOPT_FOLLOWLOCATION => false];
    if ($body !== null) $opts[CURLOPT_POSTFIELDS] = $body;
    if ($sink) $opts[CURLOPT_FILE] = $sink; else $opts[CURLOPT_RETURNTRANSFER] = true;
    curl_setopt_array($c, $opts);
    $out = curl_exec($c);
    $status = curl_getinfo($c, CURLINFO_RESPONSE_CODE);
    $type = curl_getinfo($c, CURLINFO_CONTENT_TYPE);
    $err = curl_error($c);
    curl_close($c);
    return ['status' => $status, 'body' => $sink ? null : $out, 'type' => $type, 'error' => $out === false ? $err : null];
}
function vault_dav_url($path) {
    return vault_config()['dav'] . '/' . implode('/', array_map('rawurlencode', explode('/', $path)));
}
function vault_xml_escape($s) { return htmlspecialchars((string)$s, ENT_XML1 | ENT_QUOTES, 'UTF-8'); }

const VAULT_PROP_SELECT = '<d:getlastmodified/><d:getetag/><d:getcontenttype/><d:getcontentlength/><d:resourcetype/><oc:fileid/><nc:metadata-photos-size/>';
function vault_propfind_body() {
    $dk = implode('', array_map(fn($p) => "<dk:$p/>", DK_PROPS));
    return '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns" xmlns:dk="' . DK_NS . '"><d:prop>'
        . VAULT_PROP_SELECT . $dk . '</d:prop></d:propfind>';
}

/**
 * Reads a multistatus document (a string or a file) one <d:response> at a time and
 * calls $each with the file's facts. Folders are skipped unless $withDirs. The href's user segment
 * is dropped (PROPFIND names the e-mail, SEARCH the user id).
 */
function vault_each_response($source, callable $each, $isFile = false, $withDirs = false) {
    $r = new XMLReader();
    $ok = $isFile ? $r->open($source) : $r->XML($source);
    if (!$ok) return 0;
    $n = 0;
    while ($r->read()) {
        if ($r->nodeType !== XMLReader::ELEMENT || $r->localName !== 'response' || $r->namespaceURI !== 'DAV:') continue;
        $node = @simplexml_load_string($r->readOuterXml());
        if ($node === false) continue; // not !$node: an element whose children are all namespaced casts to false
        $node->registerXPathNamespace('d', 'DAV:');
        $node->registerXPathNamespace('oc', 'http://owncloud.org/ns');
        $node->registerXPathNamespace('nc', 'http://nextcloud.org/ns');
        $node->registerXPathNamespace('dk', DK_NS);
        $ok200 = '//d:propstat[contains(d:status,"200")]/d:prop/';
        $one = function ($q) use ($node, $ok200) { $x = $node->xpath($ok200 . $q); return $x ? (string)$x[0] : null; };
        $href = rawurldecode((string)($node->xpath('d:href')[0] ?? ''));
        $path = preg_replace('#^.*?/remote\.php/dav/files/[^/]+/#', '', $href);
        if ($node->xpath($ok200 . 'd:resourcetype/d:collection')) {
            // Folders only when asked (a customer's folder tree); the index holds files.
            if ($withDirs && trim($path, '/') !== '') { $lm = $one('d:getlastmodified'); $each(['dir' => true, 'path' => rtrim($path, '/'), 'modified' => $lm ? strtotime($lm) : 0]); }
            continue;
        }
        if ($path === '' || substr($path, -1) === '/') continue;
        $w = $node->xpath($ok200 . 'nc:metadata-photos-size/width') ?: $node->xpath($ok200 . 'nc:metadata-photos-size/*[local-name()="width"]');
        $h = $node->xpath($ok200 . 'nc:metadata-photos-size/height') ?: $node->xpath($ok200 . 'nc:metadata-photos-size/*[local-name()="height"]');
        $props = [];
        foreach (DK_PROPS as $p) { $v = $one("dk:$p"); if ($v !== null && $v !== '') $props[$p] = $v; }
        $lm = $one('d:getlastmodified');
        $each([
            'path' => $path, 'fileid' => (int)$one('oc:fileid'), 'mime' => $one('d:getcontenttype'), 'size' => (int)$one('d:getcontentlength'),
            'etag' => $one('d:getetag'), 'modified' => $lm ? strtotime($lm) : 0,
            'width' => $w ? (int)$w[0] : null, 'height' => $h ? (int)$h[0] : null, 'props' => $props,
        ]);
        $n++;
    }
    $r->close();
    return $n;
}

/** Writes (or with null, removes) dk: properties on one file in Nextcloud. */
function vault_proppatch($path, array $values) {
    $set = $remove = '';
    foreach ($values as $k => $v) {
        if (!in_array($k, DK_PROPS, true)) continue;
        if ($v === null || $v === '') $remove .= "<dk:$k/>";
        else $set .= "<dk:$k>" . vault_xml_escape($v) . "</dk:$k>";
    }
    $body = '<?xml version="1.0"?><d:propertyupdate xmlns:d="DAV:" xmlns:dk="' . DK_NS . '">'
        . ($set ? "<d:set><d:prop>$set</d:prop></d:set>" : '') . ($remove ? "<d:remove><d:prop>$remove</d:prop></d:remove>" : '') . '</d:propertyupdate>';
    $res = vault_request('PROPPATCH', vault_dav_url($path), $body, ['Content-Type: application/xml; charset=utf-8'], 30);
    if ($res['status'] !== 207) throw new RuntimeException("Nextcloud did not save the change ({$res['status']})");
    if (preg_match_all('#<d:status>HTTP/1\.1 (\d+)#', (string)$res['body'], $m)) {
        foreach ($m[1] as $code) if ((int)$code >= 400) throw new RuntimeException("Nextcloud refused the change ($code)");
    }
}

/** Index columns for a set of dk: properties (as Nextcloud returns them). */
function vault_prop_columns(array $props) {
    $int = fn($v) => $v === null || $v === '' ? null : (int)$v;
    return [
        'p_status' => $props['status'] ?? null, 'p_final' => $int($props['final'] ?? null), 'p_qa' => $int($props['qa'] ?? null),
        'p_artwork_name' => $props['artwork_name'] ?? null, 'p_garment' => $props['garment'] ?? null, 'p_garment_color' => $props['garment_color'] ?? null,
        'p_view_side' => $props['view_side'] ?? null, 'p_designs' => $int($props['designs'] ?? null), 'p_qty' => $int($props['qty'] ?? null),
        'p_utilization_pct' => isset($props['utilization_pct']) && $props['utilization_pct'] !== '' ? (float)$props['utilization_pct'] : null,
        'p_ref_type' => $props['ref_type'] ?? null, 'p_ref_summary' => $props['ref_summary'] ?? null, 'p_ref_themes' => $props['ref_themes'] ?? null,
        'ref_text' => $props['ref_text'] ?? null,
    ];
}

/** Inserts or updates one file. `$withProps` false keeps what the index already knows of its dk: properties (SEARCH does not return them). */
function vault_upsert(array $f, $scan = 0, $withProps = false) {
    $rec = vault_record($f);
    if (!$rec) return false;
    $rec['seen_scan'] = $scan;
    if ($withProps) $rec += vault_prop_columns($f['props'] ?? []);
    $db = vault_db();
    // A file whose bytes changed has to have its header read again.
    $old = $db->prepare('SELECT etag, fileid FROM files WHERE fileid=? OR path=?');
    $old->execute([$rec['fileid'], $rec['path']]);
    $prev = $old->fetchAll();
    foreach ($prev as $p) if ((int)$p['fileid'] !== $rec['fileid']) $db->prepare('DELETE FROM files WHERE fileid=?')->execute([$p['fileid']]);
    $same = $prev && (int)$prev[0]['fileid'] === $rec['fileid'] && $prev[0]['etag'] === $rec['etag'];
    if (!$same) { $rec['dpi'] = null; $rec['alpha'] = null; $rec['head_checked'] = 0; }
    $cols = array_keys($rec);
    $sql = 'INSERT INTO files (' . implode(',', $cols) . ') VALUES (' . implode(',', array_fill(0, count($cols), '?')) . ')
        ON CONFLICT(fileid) DO UPDATE SET ' . implode(',', array_map(fn($c) => "$c=excluded.$c", array_diff($cols, ['fileid'])));
    $db->prepare($sql)->execute(array_values($rec));
    return !$same || $withProps;
}

// ── File headers: pixel size, resolution, transparency ─────────────────────
/** Port of the studio's readHeader (vaultKit.js): PNG, JPEG, WebP, GIF. */
function vault_read_header($b) {
    $o = ['width' => null, 'height' => null, 'dpi' => null, 'alpha' => null];
    $len = strlen($b);
    $u32 = fn($i) => $i + 4 <= $len ? unpack('N', substr($b, $i, 4))[1] : 0;
    $u16 = fn($i) => $i + 2 <= $len ? unpack('n', substr($b, $i, 2))[1] : 0;
    if ($len > 33 && substr($b, 0, 8) === "\x89PNG\r\n\x1a\n") {
        $o['width'] = $u32(16); $o['height'] = $u32(20);
        $ct = ord($b[25]); $o['alpha'] = $ct === 4 || $ct === 6;
        $i = 8;
        while ($i + 12 <= $len) {
            $l = $u32($i); $t = substr($b, $i + 4, 4);
            if ($t === 'tRNS') $o['alpha'] = true;
            if ($t === 'pHYs' && $i + 17 <= $len) { $ppm = $u32($i + 8); $o['dpi'] = ord($b[$i + 16]) === 1 && $ppm ? (int)round($ppm * 0.0254) : null; }
            if ($t === 'IDAT') break;
            $i += 12 + $l;
        }
    } elseif ($len > 20 && $u16(0) === 0xffd8) {
        $o['alpha'] = false;
        $i = 2;
        while ($i + 4 < $len && ord($b[$i]) === 0xff) {
            $m = ord($b[$i + 1]); $l = $u16($i + 2);
            if ($m === 0xe0 && substr($b, $i + 4, 4) === 'JFIF' && $i + 14 <= $len) {
                $units = ord($b[$i + 11]); $x = $u16($i + 12);
                $o['dpi'] = $units === 1 ? ($x ?: null) : ($units === 2 ? ((int)round($x * 2.54) ?: null) : null);
            }
            if ($m >= 0xc0 && $m <= 0xcf && !in_array($m, [0xc4, 0xc8, 0xcc], true) && $i + 9 <= $len) { $o['height'] = $u16($i + 5); $o['width'] = $u16($i + 7); break; }
            if ($m === 0xda) break;
            $i += 2 + $l;
        }
    } elseif ($len > 30 && substr($b, 0, 4) === 'RIFF' && substr($b, 8, 4) === 'WEBP') {
        $chunk = substr($b, 12, 4);
        $le24 = fn($i) => ord($b[$i]) | (ord($b[$i + 1]) << 8) | (ord($b[$i + 2]) << 16);
        if ($chunk === 'VP8X') { $o['alpha'] = (bool)(ord($b[20]) & 0x10); $o['width'] = 1 + $le24(24); $o['height'] = 1 + $le24(27); }
        elseif ($chunk === 'VP8L') { $v = unpack('V', substr($b, 21, 4))[1]; $o['width'] = ($v & 0x3fff) + 1; $o['height'] = (($v >> 14) & 0x3fff) + 1; $o['alpha'] = (bool)(($v >> 28) & 1); }
        elseif ($chunk === 'VP8 ') { $o['width'] = unpack('v', substr($b, 26, 2))[1] & 0x3fff; $o['height'] = unpack('v', substr($b, 28, 2))[1] & 0x3fff; $o['alpha'] = false; }
    } elseif ($len > 10 && substr($b, 0, 4) === 'GIF8') {
        $o['width'] = unpack('v', substr($b, 6, 2))[1]; $o['height'] = unpack('v', substr($b, 8, 2))[1];
    }
    return $o;
}
const VAULT_HEADER_BYTES = 131072;
function vault_is_image_row($r) { return (bool)preg_match('/^(png|jpe?g|webp|gif)$/', (string)$r['ext']); }

/** Reads the first bytes of up to $max listed image files at once (HTTP Range) and stores what their headers say. */
function vault_fill_headers(array $rows, $max = 24) {
    $todo = array_slice(array_values(array_filter($rows, fn($r) => !$r['head_checked'] && vault_is_image_row($r))), 0, $max);
    if (!$todo) return 0;
    $cfg = vault_config();
    $mh = curl_multi_init(); $handles = [];
    foreach ($todo as $r) {
        $c = curl_init(vault_dav_url($r['path']));
        curl_setopt_array($c, [CURLOPT_USERPWD => $cfg['auth'], CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 20, CURLOPT_CONNECTTIMEOUT => 5,
            CURLOPT_HTTPHEADER => ['Range: bytes=0-' . (VAULT_HEADER_BYTES - 1)]]);
        curl_multi_add_handle($mh, $c); $handles[] = [$c, $r];
    }
    do { $st = curl_multi_exec($mh, $running); if ($running) curl_multi_select($mh, 1.0); } while ($running && $st === CURLM_OK);
    $db = vault_db(); $n = 0;
    $up = $db->prepare('UPDATE files SET width=COALESCE(width,?), height=COALESCE(height,?), dpi=?, alpha=?, head_checked=1 WHERE fileid=?');
    $gone = $db->prepare('DELETE FROM files WHERE fileid=?');
    foreach ($handles as [$c, $r]) {
        $code = curl_getinfo($c, CURLINFO_RESPONSE_CODE);
        $body = curl_multi_getcontent($c);
        if ($code === 404) { $gone->execute([$r['fileid']]); $n++; }
        elseif ($code === 200 || $code === 206) {
            $h = vault_read_header(substr((string)$body, 0, VAULT_HEADER_BYTES));
            $up->execute([$h['width'], $h['height'], $h['dpi'], $h['alpha'] === null ? null : (int)$h['alpha'], $r['fileid']]);
            $n++;
        }
        curl_multi_remove_handle($mh, $c); curl_close($c);
    }
    curl_multi_close($mh);
    return $n;
}

// ── Sync ────────────────────────────────────────────────────────────────────
/** Everything modified since the cursor (one SEARCH per root). Returns how many rows changed. */
function vault_sync_changes() {
    $cfg = vault_config();
    $since = (int)vault_meta('search_cursor');
    if (!$since) return 0;
    $changed = 0; $newest = $since;
    foreach ($cfg['roots'] as $root) {
        $body = '<?xml version="1.0" encoding="UTF-8"?><d:searchrequest xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns"><d:basicsearch>'
            . '<d:select><d:prop>' . VAULT_PROP_SELECT . '</d:prop></d:select>'
            . '<d:from><d:scope><d:href>' . vault_xml_escape('/files/' . $cfg['user'] . '/' . $root) . '</d:href><d:depth>infinity</d:depth></d:scope></d:from>'
            . '<d:where><d:gt><d:prop><d:getlastmodified/></d:prop><d:literal>' . gmdate('Y-m-d\TH:i:s\Z', $since - 120) . '</d:literal></d:gt></d:where>'
            . '<d:orderby><d:order><d:prop><d:getlastmodified/></d:prop><d:ascending/></d:order></d:orderby><d:limit><d:nresults>2000</d:nresults></d:limit></d:basicsearch></d:searchrequest>';
        $res = vault_request('SEARCH', $cfg['url'] . '/remote.php/dav/', $body, ['Content-Type: text/xml; charset=utf-8'], 60);
        if ($res['status'] !== 207) throw new RuntimeException("Nextcloud change search failed ({$res['status']})");
        vault_each_response($res['body'], function ($f) use (&$changed, &$newest) {
            if (vault_upsert($f, (int)vault_meta('scan_id'), false)) $changed++;
            $newest = max($newest, $f['modified']);
        });
    }
    vault_meta('search_cursor', $newest);
    if ($changed) vault_bump();
    return $changed;
}

/** Walks every watched root (PROPFIND, Depth infinity) with the dk: properties, then drops files Nextcloud no longer has. */
function vault_full_scan() {
    $cfg = vault_config();
    $db = vault_db();
    $scan = (int)vault_meta('scan_id') + 1;
    $started = time(); $count = 0;
    foreach ($cfg['roots'] as $root) {
        $tmp = tempnam(sys_get_temp_dir(), 'vaultscan');
        $fh = fopen($tmp, 'w');
        $res = vault_request('PROPFIND', vault_dav_url($root) . '/', vault_propfind_body(), ['Depth: infinity', 'Content-Type: application/xml'], 900, $fh);
        fclose($fh);
        if ($res['status'] !== 207) { @unlink($tmp); throw new RuntimeException("Nextcloud scan of $root failed ({$res['status']})"); }
        // Committed every 300 files: one transaction over the whole walk held the index's
        // write lock for minutes, and the screens' own small writes timed out meanwhile.
        $db->beginTransaction(); $batch = 0;
        $count += vault_each_response($tmp, function ($f) use ($scan, $db, &$batch) {
            vault_upsert($f, $scan, true);
            if (++$batch % 300 === 0) { $db->commit(); $db->beginTransaction(); }
        }, true);
        $db->commit();
        @unlink($tmp);
    }
    // Only a complete pass may remove rows. Files written since the scan began are kept.
    $del = $db->prepare('DELETE FROM files WHERE seen_scan < ? AND modified < ?');
    $del->execute([$scan, $started]);
    vault_meta('scan_id', $scan);
    vault_meta('full_scan_at', time());
    if (!(int)vault_meta('search_cursor')) vault_meta('search_cursor', $started);
    vault_bump();
    return ['files' => $count, 'removed' => $del->rowCount()];
}

// ── Big images ──────────────────────────────────────────────────────────────
// Nextcloud makes no preview of an image over 50 MB (preview_max_filesize_image):
// the big gang sheets. The sync service downloads each once (minutes each: the
// link to Nextcloud is slow), shrinks it to a 1400 px master with libvips, and
// the thumbnail endpoint cuts every size from that master.
const VAULT_BIG_IMAGE = 50 * 1048576;
function vault_master_path(array $r) {
    return vault_config()['dir'] . '/thumbs/' . $r['fileid'] . '-' . preg_replace('/\W/', '', (string)$r['etag']) . '-master.png';
}
function vault_make_master(array $r) {
    $master = vault_master_path($r);
    if (is_file($master)) return true;
    if (!is_dir(dirname($master))) @mkdir(dirname($master), 0770, true);
    $src = tempnam(sys_get_temp_dir(), 'vaultbig') . '.' . ($r['ext'] ?: 'png');
    $fh = fopen($src, 'w');
    $res = vault_request('GET', vault_dav_url($r['path']), null, [], 1800, $fh);
    fclose($fh);
    if ($res['status'] === 200) exec('vipsthumbnail ' . escapeshellarg($src) . ' --size 1400x1400 -o ' . escapeshellarg($master . '.tmp.png') . ' 2>&1', $o, $code);
    @unlink($src);
    if (!is_file($master . '.tmp.png')) return false;
    rename($master . '.tmp.png', $master);
    return true;
}
/** Makes the masters still missing, newest first, for at most $seconds. */
function vault_make_masters($seconds = 900) {
    $until = time() + $seconds; $made = 0;
    $rows = vault_db()->query("SELECT * FROM files WHERE is_thumb=0 AND size > " . VAULT_BIG_IMAGE . " AND ext IN ('png','jpg','jpeg','webp') ORDER BY modified DESC")->fetchAll();
    foreach ($rows as $r) {
        if (time() >= $until) break;
        if (is_file(vault_master_path($r))) continue;
        if (vault_make_master($r)) $made++;
    }
    return $made;
}
