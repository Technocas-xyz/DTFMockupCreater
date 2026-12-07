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

require_once __DIR__ . '/auth-helpers.php';

header('Cache-Control: no-store');

function prFail($status, $message) {
    http_response_code($status);
    header('Content-Type: application/json');
    echo json_encode(['error' => $message]);
    exit;
}

$user = requireAuth();
if (($user['role'] ?? '') !== 'superadmin' && !in_array('printready', $user['page_access'] ?? [], true)) {
    prFail(403, "You don't have access to the Print Ready page");
}

$base = rtrim(getenv('PRINT_READY_URL') ?: 'http://print-ready:8000', '/');
$token = trim(getenv('PRINT_READY_TOKEN') ?: '');
$action = $_GET['action'] ?? '';
$jobId = $_GET['id'] ?? '';

if (in_array($action, ['status', 'file', 'delete'], true) && !preg_match('/^[0-9a-f]{32}$/', $jobId)) {
    prFail(400, 'Invalid job id');
}

function prHeaders($token, $extra = []) {
    return array_merge($token !== '' ? ['X-Print-Ready-Token: ' . $token] : [], $extra);
}

// JSON request/response — small payloads, buffered.
function prJson($method, $url, $token, $fields = null, $timeout = 60) {
    $curl = curl_init($url);
    curl_setopt_array($curl, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_CUSTOMREQUEST => $method,
        CURLOPT_HTTPHEADER => prHeaders($token),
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

if ($action === 'file') {
    $name = $_GET['name'] ?? '';
    if (!preg_match('/^[A-Za-z0-9._-]{1,140}$/', $name)) prFail(400, 'Invalid file name');
    set_time_limit(600);

    // Stream straight through: a 22" print at 300 PPI is easily 100 MB, far
    // above what PHP should hold in memory.
    $status = 0;
    $upstream = [];
    $started = false;
    $errorBody = '';
    $curl = curl_init("$base/jobs/$jobId/files/" . rawurlencode($name));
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
        CURLOPT_WRITEFUNCTION => function ($c, $chunk) use (&$status, &$upstream, &$started, &$errorBody, $name) {
            if ($status !== 200) { $errorBody .= $chunk; return strlen($chunk); }
            if (!$started) {
                $started = true;
                header('Content-Type: ' . ($upstream['content-type'] ?? 'application/octet-stream'));
                if (isset($upstream['content-length'])) header('Content-Length: ' . $upstream['content-length']);
                header('Content-Disposition: inline; filename="' . $name . '"');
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

prFail(400, 'Unknown action');
