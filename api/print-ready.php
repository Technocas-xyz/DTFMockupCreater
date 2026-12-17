<?php
// ── Print Ready → internal processing service ────────────────────────────────
// The Print Ready page never talks to the Python service directly: that service
// sits on the internal Docker network with no published port. This endpoint
// checks the studio session (and that the user may open the Print Ready page),
// then forwards the request.
//
//   GET  ?action=capabilities          what the server can do (AI, profiles…)
//   POST ?action=create                multipart: file, options (JSON)
//   GET  ?action=status&id=<job>       progress and step reports
//   GET  ?action=file&id=<job>&name=…  a result file or preview (streamed)
//   POST ?action=delete&id=<job>
//   POST ?action=qa&id=<job>&name=…     PhotoCraft QA report for a result PNG

require_once __DIR__ . '/auth-helpers.php';

header('Cache-Control: no-store');

function prFail($status, $message) {
    http_response_code($status);
    header('Content-Type: application/json');
    echo json_encode(['error' => $message]);
    exit;
}

// Full QA report into dtf.print_ready_qa_reports (score, band, summary, every
// check and measurement, plus the Print Ready job it came from). Best effort:
// a database problem is logged and never stops the QA answer reaching the page.
function prSaveQaReport($qa, $jobId, $resultName, $user, $base, $token, $qaSeconds) {
    try {
        $job = null;
        $c = curl_init("$base/jobs/$jobId");
        curl_setopt_array($c, [CURLOPT_RETURNTRANSFER => true, CURLOPT_HTTPHEADER => prHeaders($token), CURLOPT_CONNECTTIMEOUT => 5, CURLOPT_TIMEOUT => 15]);
        $jb = curl_exec($c); curl_close($c);
        if ($jb !== false) { $j = json_decode($jb, true); if (is_array($j) && isset($j['id'])) $job = $j; }
        $checks = is_array($qa['checks'] ?? null) ? $qa['checks'] : [];
        $count = function ($st) use ($checks) { return count(array_filter($checks, fn($k) => ($k['status'] ?? '') === $st)); };
        $im = $qa['image'] ?? [];
        $pin = $im['print_in'] ?? [null, null];
        // Own connection, not getDB(): getDB() answers 500 and exits when the
        // database is down, which would replace the QA reply the page is waiting for.
        $u = parse_url(getenv('DATABASE_URL') ?: '');
        if (!$u || !isset($u['host'], $u['path'])) throw new RuntimeException('DATABASE_URL missing');
        $schema = getenv('DB_SCHEMA') ?: 'dtf';
        if (!preg_match('/^[a-z_][a-z0-9_]*$/', $schema)) throw new RuntimeException('bad schema');
        $db = new PDO(sprintf('pgsql:host=%s;port=%d;dbname=%s', $u['host'], $u['port'] ?? 5432, ltrim($u['path'], '/')),
            urldecode($u['user'] ?? 'postgres'), urldecode($u['pass'] ?? ''),
            [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_TIMEOUT => 5]);
        $db->exec("SET search_path TO {$schema}, public");
        $db->exec("CREATE TABLE IF NOT EXISTS print_ready_qa_reports (id bigserial PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(), source text NOT NULL DEFAULT 'print_ready_page', run_label text, seq_no int, user_id bigint, username text, job_id text, source_filename text, result_filename text, status text NOT NULL DEFAULT 'done', error text, score int, band text, pass_count int, warn_count int, fail_count int, width_px int, height_px int, dpi numeric, print_w_in numeric, print_h_in numeric, has_alpha boolean, file_kb numeric, summary text, checks jsonb, measurements jsonb, report jsonb, job jsonb, print_ready_seconds numeric, qa_seconds numeric)");
        $st = $db->prepare("INSERT INTO print_ready_qa_reports (source, user_id, username, job_id, source_filename, result_filename, status, score, band, pass_count, warn_count, fail_count, width_px, height_px, dpi, print_w_in, print_h_in, has_alpha, file_kb, summary, checks, measurements, report, job, print_ready_seconds, qa_seconds)
            VALUES ('print_ready_page', :uid, :uname, :job_id, :src, :res, 'done', :score, :band, :p, :w, :f, :wpx, :hpx, :dpi, :pw, :ph, :alpha, :kb, :summary, CAST(:checks AS jsonb), CAST(:meas AS jsonb), CAST(:report AS jsonb), CAST(:job AS jsonb), :prs, :qas)");
        $num = fn($v) => is_numeric($v) ? $v : null;
        $st->execute([
            ':uid' => isset($user['id']) && is_numeric($user['id']) ? (int)$user['id'] : null,
            ':uname' => $user['username'] ?? ($user['email'] ?? null),
            ':job_id' => $jobId,
            ':src' => $job['filename'] ?? null,
            ':res' => $resultName,
            ':score' => isset($qa['score']) && is_numeric($qa['score']) ? (int)round($qa['score']) : null,
            ':band' => $qa['band'] ?? null,
            ':p' => $count('pass'), ':w' => $count('warn'), ':f' => $count('fail'),
            ':wpx' => isset($im['width']) && is_numeric($im['width']) ? (int)$im['width'] : null,
            ':hpx' => isset($im['height']) && is_numeric($im['height']) ? (int)$im['height'] : null,
            ':dpi' => $num($im['dpi'] ?? null), ':pw' => $num($pin[0] ?? null), ':ph' => $num($pin[1] ?? null),
            ':alpha' => isset($im['has_alpha']) ? ($im['has_alpha'] ? 'true' : 'false') : null,
            ':kb' => $num($im['file_kb'] ?? null),
            ':summary' => $qa['summary'] ?? null,
            ':checks' => json_encode($checks),
            ':meas' => json_encode($qa['measurements'] ?? null),
            ':report' => json_encode($qa),
            ':job' => $job ? json_encode($job) : null,
            ':prs' => (isset($job['started'], $job['finished']) && is_numeric($job['started']) && is_numeric($job['finished'])) ? round($job['finished'] - $job['started'], 1) : null,
            ':qas' => $qaSeconds,
        ]);
    } catch (Throwable $e) {
        error_log('[print-ready] QA report not saved: ' . $e->getMessage());
    }
}

$user = requireAuth();
$action = $_GET['action'] ?? '';
$isBatch = strpos($action, 'batch_') === 0;
$access = $user['page_access'] ?? [];
if (($user['role'] ?? '') !== 'superadmin'
    && !in_array('printready', $access, true)
    && !($isBatch && in_array('prbatch', $access, true))) {
    prFail(403, "You don't have access to the Print Ready page");
}

$base = rtrim(getenv('PRINT_READY_URL') ?: 'http://print-ready:8000', '/');
$token = trim(getenv('PRINT_READY_TOKEN') ?: '');
$jobId = $_GET['id'] ?? '';

$idActions = ['status', 'file', 'delete', 'qa', 'batch_get', 'batch_run', 'batch_pause', 'batch_delete',
              'batch_item', 'batch_preview', 'batch_export', 'batch_upload_file', 'batch_upload_done',
              'batch_print', 'batch_download'];
if (in_array($action, $idActions, true) && !preg_match('/^[0-9a-f]{32}$/', $jobId)) {
    prFail(400, 'Invalid job id');
}

function prHeaders($token, $extra = []) {
    return array_merge($token !== '' ? ['X-Print-Ready-Token: ' . $token] : [], $extra);
}

// JSON request/response — small payloads, buffered. An array $fields is sent
// as multipart; a string is sent as-is (JSON bodies).
function prJson($method, $url, $token, $fields = null, $timeout = 60, $extraHeaders = []) {
    $curl = curl_init($url);
    curl_setopt_array($curl, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_CUSTOMREQUEST => $method,
        CURLOPT_HTTPHEADER => prHeaders($token, $extraHeaders),
        CURLOPT_CONNECTTIMEOUT => 10,
        CURLOPT_TIMEOUT => $timeout,
    ]);
    if ($fields !== null) curl_setopt($curl, CURLOPT_POSTFIELDS, $fields);
    $body = curl_exec($curl);
    $status = curl_getinfo($curl, CURLINFO_RESPONSE_CODE);
    $error = curl_error($curl);
    curl_close($curl);

    if ($body === false) prFail(502, 'The print-ready service is not reachable' . ($error ? ": $error" : ''));
    $data = json_decode($body, true);
    if ($status >= 400) {
        $detail = is_array($data) ? ($data['detail'] ?? $data['error'] ?? null) : null;
        if (is_array($detail)) $detail = json_encode($detail);
        prFail($status, $detail ?: "The print-ready service returned HTTP $status");
    }
    header('Content-Type: application/json');
    echo $body;
    exit;
}

if ($action === 'capabilities') {
    prJson('GET', "$base/capabilities", $token, null, 30);
}

if ($action === 'status') {
    prJson('GET', "$base/jobs/$jobId", $token, null, 20);
}

if ($action === 'delete') {
    if ($_SERVER['REQUEST_METHOD'] !== 'POST') prFail(405, 'POST required');
    prJson('DELETE', "$base/jobs/$jobId", $token, null, 20);
}

if ($action === 'create') {
    if ($_SERVER['REQUEST_METHOD'] !== 'POST') prFail(405, 'POST required');
    if (!isset($_FILES['file']) || $_FILES['file']['error'] !== UPLOAD_ERR_OK) {
        $code = $_FILES['file']['error'] ?? 'missing';
        prFail(400, in_array($code, [UPLOAD_ERR_INI_SIZE, UPLOAD_ERR_FORM_SIZE], true)
            ? 'The image is larger than this server accepts'
            : "An image file is required (upload error: $code)");
    }
    $options = $_POST['options'] ?? '{}';
    if (!is_array(json_decode($options, true))) prFail(400, 'Options must be a JSON object');
    $name = preg_replace('/[^\w.\- ]+/u', '_', basename($_FILES['file']['name'] ?: 'artwork.png'));

    error_log(sprintf('[print-ready] %s started a job for %s', $user['username'] ?? '?', $name));
    prJson('POST', "$base/jobs", $token, [
        'options' => $options,
        'file' => new CURLFile($_FILES['file']['tmp_name'], $_FILES['file']['type'] ?: 'application/octet-stream', $name),
    ], 300);
}

// ── QA of a finished print-ready file ──
// The file is fetched from the print-ready service and sent to the PhotoCraft
// QA API here on the server, so the (often 10–50 MB) PNG never travels back
// through the browser and the QA key never leaves the server.
if ($action === 'qa') {
    if ($_SERVER['REQUEST_METHOD'] !== 'POST') prFail(405, 'POST required');
    $name = $_GET['name'] ?? '';
    if (!preg_match('/^[A-Za-z0-9._-]{1,140}\.png$/', $name)) prFail(400, 'Invalid file name');
    $qaUrl = trim(getenv('PHOTOCRAFT_QA_URL') ?: 'https://photocraft.31-97-110-197.sslip.io/qa-test/api/v1/qa/print-ready');
    $qaKey = trim(getenv('PHOTOCRAFT_QA_KEY') ?: '');
    if ($qaKey === '') prFail(500, 'QA is not configured on this server (PHOTOCRAFT_QA_KEY is missing)');
    set_time_limit(600);

    $tmp = tempnam(sys_get_temp_dir(), 'prqa');
    $fh = fopen($tmp, 'wb');
    $curl = curl_init("$base/jobs/$jobId/files/" . rawurlencode($name));
    curl_setopt_array($curl, [
        CURLOPT_HTTPHEADER => prHeaders($token),
        CURLOPT_FILE => $fh,
        CURLOPT_CONNECTTIMEOUT => 10,
        CURLOPT_TIMEOUT => 300,
        CURLOPT_FAILONERROR => true,
    ]);
    $ok = curl_exec($curl);
    $status = curl_getinfo($curl, CURLINFO_RESPONSE_CODE);
    $error = curl_error($curl);
    curl_close($curl);
    fclose($fh);
    if (!$ok) { @unlink($tmp); prFail($status === 404 ? 404 : 502, 'The print-ready file could not be read' . ($error ? ": $error" : '')); }

    $qaStarted = microtime(true);
    $curl = curl_init($qaUrl);
    curl_setopt_array($curl, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_POST => true,
        CURLOPT_HTTPHEADER => ['X-API-Key: ' . $qaKey, 'Accept: application/json'],
        CURLOPT_POSTFIELDS => ['file' => new CURLFile($tmp, 'image/png', $name)],
        CURLOPT_CONNECTTIMEOUT => 15,
        CURLOPT_TIMEOUT => 300,
    ]);
    $body = curl_exec($curl);
    $status = curl_getinfo($curl, CURLINFO_RESPONSE_CODE);
    $error = curl_error($curl);
    curl_close($curl);
    @unlink($tmp);
    $qaSeconds = round(microtime(true) - $qaStarted, 1);

    if ($body === false) prFail(502, 'The QA service is not reachable' . ($error ? ": $error" : ''));
    $data = json_decode($body, true);
    if ($status >= 400 || !is_array($data)) {
        $detail = is_array($data) ? ($data['detail'] ?? $data['error'] ?? null) : null;
        if (is_array($detail)) $detail = json_encode($detail);
        // A rejected key is this server's configuration, not the user's session.
        prFail($status === 401 || $status === 403 ? 502 : ($status ?: 502),
            'QA service: ' . ($detail ?: "HTTP $status"));
    }
    prSaveQaReport($data, $jobId, $name, $user, $base, $token, $qaSeconds);
    header('Content-Type: application/json');
    echo $body;
    exit;
}

// ── Batches: Vault → Print Ready + QA, one chunk at a time ──
if ($action === 'batch_list') prJson('GET', "$base/batches", $token, null, 20);
if ($action === 'batch_get') prJson('GET', "$base/batches/$jobId", $token, null, 30);
if ($action === 'batch_item') {
    $idx = filter_var($_GET['idx'] ?? '', FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
    if ($idx === false) prFail(400, 'Invalid item');
    prJson('GET', "$base/batches/$jobId/items/$idx", $token, null, 20);
}
if ($action === 'batch_create') {
    if ($_SERVER['REQUEST_METHOD'] !== 'POST') prFail(405, 'POST required');
    $in = json_decode(file_get_contents('php://input'), true);
    if (!is_array($in)) prFail(400, 'JSON body required');
    error_log(sprintf('[print-ready] %s created batch "%s"', $user['username'] ?? '?', $in['name'] ?? ''));
    prJson('POST', "$base/batches", $token, json_encode($in), 30, ['Content-Type: application/json']);
}
// Batch from uploaded files: create, then one file per request (each can be
// large), then finish.
if ($action === 'batch_upload_create') {
    if ($_SERVER['REQUEST_METHOD'] !== 'POST') prFail(405, 'POST required');
    $in = json_decode(file_get_contents('php://input'), true);
    if (!is_array($in)) prFail(400, 'JSON body required');
    error_log(sprintf('[print-ready] %s created upload batch "%s"', $user['username'] ?? '?', $in['name'] ?? ''));
    prJson('POST', "$base/batches/upload", $token, json_encode($in), 30, ['Content-Type: application/json']);
}
if ($action === 'batch_upload_file') {
    if ($_SERVER['REQUEST_METHOD'] !== 'POST') prFail(405, 'POST required');
    if (!isset($_FILES['file']) || $_FILES['file']['error'] !== UPLOAD_ERR_OK) {
        $code = $_FILES['file']['error'] ?? 'missing';
        prFail(400, in_array($code, [UPLOAD_ERR_INI_SIZE, UPLOAD_ERR_FORM_SIZE], true)
            ? 'The file is larger than this server accepts'
            : "A file is required (upload error: $code)");
    }
    $name = preg_replace('/[^\w.\- ()]+/u', '_', basename($_FILES['file']['name'] ?: 'artwork.png'));
    prJson('POST', "$base/batches/$jobId/files", $token, [
        'file' => new CURLFile($_FILES['file']['tmp_name'], $_FILES['file']['type'] ?: 'application/octet-stream', $name),
    ], 300);
}
if ($action === 'batch_upload_done') {
    if ($_SERVER['REQUEST_METHOD'] !== 'POST') prFail(405, 'POST required');
    prJson('POST', "$base/batches/$jobId/finish", $token, '', 30);
}
if ($action === 'batch_run') {
    if ($_SERVER['REQUEST_METHOD'] !== 'POST') prFail(405, 'POST required');
    // The QA key travels to the service per run and is only held in memory there.
    $qaUrl = trim(getenv('PHOTOCRAFT_QA_URL') ?: 'https://photocraft.31-97-110-197.sslip.io/qa-test/api/v1/qa/print-ready');
    $qaKey = trim(getenv('PHOTOCRAFT_QA_KEY') ?: '');
    if ($qaKey === '') prFail(500, 'QA is not configured on this server (PHOTOCRAFT_QA_KEY is missing)');
    $in = json_decode(file_get_contents('php://input'), true);
    $body = json_encode([
        'chunk' => isset($in['chunk']) && $in['chunk'] !== null ? (int)$in['chunk'] : null,
        'retry_failed' => !empty($in['retry_failed']),
    ]);
    error_log(sprintf('[print-ready] %s started batch %s chunk %s', $user['username'] ?? '?', $jobId, $in['chunk'] ?? 'next'));
    prJson('POST', "$base/batches/$jobId/run", $token, $body, 30,
        ['Content-Type: application/json', 'X-QA-Key: ' . $qaKey, 'X-QA-Url: ' . $qaUrl]);
}
if ($action === 'batch_pause') {
    if ($_SERVER['REQUEST_METHOD'] !== 'POST') prFail(405, 'POST required');
    prJson('POST', "$base/batches/$jobId/pause", $token, '', 20);
}
if ($action === 'batch_delete') {
    if ($_SERVER['REQUEST_METHOD'] !== 'POST') prFail(405, 'POST required');
    prJson('DELETE', "$base/batches/$jobId", $token, null, 60);
}
if ($action === 'batch_preview') {
    $idx = filter_var($_GET['idx'] ?? '', FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
    $kind = $_GET['kind'] ?? '';
    if ($idx === false || !in_array($kind, ['before', 'after'], true)) prFail(400, 'Invalid preview');
    prStream("$base/batches/$jobId/items/$idx/$kind.png", $token, "$idx-$kind.png", 'inline');
}
if ($action === 'batch_export') {
    prStream("$base/batches/$jobId/export.csv", $token, 'print-ready-qa-report.csv', 'attachment');
}
// Full-size print files. These are plain browser downloads (the page passes
// its session token in the URL), so a ZIP of many GB goes straight to disk.
if ($action === 'batch_print') {
    $idx = filter_var($_GET['idx'] ?? '', FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
    $kind = $_GET['kind'] ?? 'print';
    if ($idx === false || !in_array($kind, ['print', 'underbase'], true)) prFail(400, 'Invalid file');
    prStream("$base/batches/$jobId/items/$idx/print/$kind", $token, null, 'attachment', 1800);
}
if ($action === 'batch_download') {
    error_log(sprintf('[print-ready] %s downloaded batch %s', $user['username'] ?? '?', $jobId));
    prStream("$base/batches/$jobId/download.zip", $token, null, 'attachment', 0);
}

if ($action === 'file') {
    $name = $_GET['name'] ?? '';
    if (!preg_match('/^[A-Za-z0-9._-]{1,140}$/', $name)) prFail(400, 'Invalid file name');
    prStream("$base/jobs/$jobId/files/" . rawurlencode($name), $token, $name, 'inline');
}

prFail(400, 'Unknown action');

// Stream straight through: a 22" print at 300 PPI is easily 100 MB, far
// above what PHP should hold in memory. $name null keeps the service's own
// file name; $timeout 0 means no limit (a whole batch as one ZIP).
function prStream($url, $token, $name, $disposition, $timeout = 600) {
    set_time_limit($timeout);
    while (ob_get_level() > 0) ob_end_flush();
    $status = 0;
    $upstream = [];
    $started = false;
    $errorBody = '';
    $curl = curl_init($url);
    curl_setopt_array($curl, [
        CURLOPT_HTTPHEADER => prHeaders($token),
        CURLOPT_CONNECTTIMEOUT => 10,
        CURLOPT_TIMEOUT => $timeout,
        CURLOPT_HEADERFUNCTION => function ($c, $line) use (&$status, &$upstream) {
            if (preg_match('#^HTTP/\S+\s+(\d{3})#', $line, $m)) { $status = (int)$m[1]; $upstream = []; }
            $parts = explode(':', $line, 2);
            if (count($parts) === 2) $upstream[strtolower(trim($parts[0]))] = trim($parts[1]);
            return strlen($line);
        },
        CURLOPT_WRITEFUNCTION => function ($c, $chunk) use (&$status, &$upstream, &$started, &$errorBody, $name, $disposition) {
            if ($status !== 200) { $errorBody .= $chunk; return strlen($chunk); }
            if (!$started) {
                $started = true;
                header('Content-Type: ' . ($upstream['content-type'] ?? 'application/octet-stream'));
                if (isset($upstream['content-length'])) header('Content-Length: ' . $upstream['content-length']);
                if ($name === null && isset($upstream['content-disposition'])) {
                    header('Content-Disposition: ' . $upstream['content-disposition']);
                } else {
                    header('Content-Disposition: ' . $disposition . '; filename="' . ($name ?? 'download') . '"');
                }
                header('X-Content-Type-Options: nosniff');
            }
            echo $chunk;
            flush();
            return strlen($chunk);
        },
    ]);
    $ok = curl_exec($curl);
    $error = curl_error($curl);
    curl_close($curl);
    if ($started) exit;
    if ($ok === false) prFail(502, 'The print-ready service is not reachable' . ($error ? ": $error" : ''));
    $data = json_decode($errorBody, true);
    prFail($status ?: 502, (is_array($data) ? ($data['detail'] ?? $data['error'] ?? null) : null) ?: 'File not available');
}
