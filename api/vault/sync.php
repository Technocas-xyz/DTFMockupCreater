<?php
/**
 * Keeps the Design Studio's Nextcloud index fresh. Run as its own service
 * (docker-compose "vault-sync"):  php api/vault/sync.php --loop
 *
 *  - a full walk of the watched roots on start and every VAULT_FULL_SCAN_MIN
 *    (default 60) minutes: picks up dk: properties and drops deleted files;
 *  - in between, one WebDAV SEARCH per root every VAULT_POLL_SEC (default 20)
 *    seconds for files changed since the last look (Nextcloud's webhooks never
 *    arrive on this server, so polling is how the vault stays live).
 *
 * `php api/vault/sync.php --once` runs one full scan and exits.
 * `php api/vault/sync.php --masters` loops on the slow job: preview copies of the
 * images Nextcloud will not preview (over 50 MB), one download at a time.
 */
if (PHP_SAPI !== 'cli') { http_response_code(404); exit; }
require __DIR__ . '/lib.php';

$cfg = vault_config();
if (!$cfg['configured']) { fwrite(STDERR, "Nextcloud is not configured (NEXTCLOUD_URL / USER / APP_PASSWORD)\n"); exit(1); }
$loop = in_array('--loop', $argv, true);
if (in_array('--masters', $argv, true)) {
    for (;;) {
        try { $m = vault_make_masters(3600); if ($m) fwrite(STDOUT, '[' . gmdate('c') . "] big-image previews made: $m\n"); }
        catch (Throwable $e) { fwrite(STDERR, '[' . gmdate('c') . '] masters: ' . $e->getMessage() . "\n"); }
        sleep(300);
    }
}
$poll = max(5, (int)(getenv('VAULT_POLL_SEC') ?: 20));
$fullEvery = max(5, (int)(getenv('VAULT_FULL_SCAN_MIN') ?: 60)) * 60;
$log = fn($m) => fwrite(STDOUT, '[' . gmdate('c') . "] $m\n");

do {
    try {
        $last = (int)vault_meta('full_scan_at');
        if (!$last || time() - $last >= $fullEvery || !$loop) {
            $t = microtime(true);
            $r = vault_full_scan();
            $log(sprintf('full scan: %d entries, %d removed, %.1fs', $r['files'], $r['removed'], microtime(true) - $t));
        } else {
            $n = vault_sync_changes();
            if ($n) $log("changes: $n");
        }
        vault_meta('sync_ok_at', time());
        vault_meta('sync_error', '');
    } catch (Throwable $e) {
        vault_meta('sync_error', $e->getMessage());
        $log('error: ' . $e->getMessage());
    }
    if ($loop) sleep($poll);
} while ($loop);
