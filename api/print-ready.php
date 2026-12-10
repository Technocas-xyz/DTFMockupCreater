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
              'batch_item', 'batch_preview', 'batch_export'];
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

    if ($body === false) prFail(502, 'The QA service is not reachable' . ($error ? ": $error" : ''));
    $data = json_decode($body, true);
    if ($status >= 400 || !is_array($data)) {
        $detail = is_array($data) ? ($data['detail'] ?? $data['error'] ?? null) : null;
        if (is_array($detail)) $detail = json_encode($detail);
        // A rejected key is this server's configuration, not the user's session.
        prFail($status === 401 || $status === 403 ? 502 : ($status ?: 502),
            'QA service: ' . ($detail ?: "HTTP $status"));
    }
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

if ($action === 'file') {
    $name = $_GET['name'] ?? '';
    if (!preg_match('/^[A-Za-z0-9._-]{1,140}$/', $name)) prFail(400, 'Invalid file name');
    prStream("$base/jobs/$jobId/files/" . rawurlencode($name), $token, $name, 'inline');
}

prFail(400, 'Unknown action');

// Stream straight through: a 22" print at 300 PPI is easily 100 MB, far
// above what PHP should hold in memory.
function prStream($url, $token, $name, $disposition) {
    set_time_limit(600);
    $status = 0;
    $upstream = [];
    $started = false;
    $errorBody = '';
    $curl = curl_init($url);
    curl_setopt_array($curl, [
        CURLOPT_HTTPHEADER => prHeaders($token),
        CURLOPT_CONNECTTIMEOUT => 10,
        CURLOPT_TIMEOUT => 600,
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
                header('Content-Disposition: ' . $disposition . '; filename="' . $name . '"');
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
