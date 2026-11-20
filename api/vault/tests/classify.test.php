<?php
// php api/vault/tests/classify.test.php — the Nextcloud index reads a file the way Printshop does.
require __DIR__ . '/../lib.php';
$fail = 0;
$eq = function ($got, $want, $what) use (&$fail) { if ($got !== $want) { $fail++; echo "FAIL $what: got " . var_export($got, true) . ', want ' . var_export($want, true) . "\n"; } };
$r = fn($p) => vault_record(['path' => $p, 'fileid' => 1, 'size' => 10, 'modified' => 1]);
$x = $r('Leads 2.0/261120_Rosangel_Chacon/sent/AW-RCH04-0002-OUT.jpg');
$eq($x['lifecycle'], 'OUT', 'named OUT'); $eq($x['folder'], 'sent', 'folder'); $eq($x['entity_name'], 'Rosangel Chacon', 'name from folder');
$eq($x['artwork_code'], 'AW-RCH04-0002', 'code'); $eq($x['asset_number'], 2, 'number'); $eq($x['customer_folder'], '261120_Rosangel_Chacon', 'customer key');
$eq($r('Leads 2.0/C/Artworks/AW-KM01-00011-FNLA.png')['artwork_code'], 'AW-KM01-0011', 'five-digit number folded to four');
$eq($r('Leads 2.0/C/Artworks/AW-KM01-00011-FNLA.png')['production_base'], 1, 'FNLA is production');
$eq($r('Leads 2.0/C/ARTWORKS/logo.png')['lifecycle'], 'WRK', 'legacy file in Artworks is WRK');
$eq($r('Leads 2.0/C/ARTWORKS/logo.png')['folder'], 'Artworks', 'folder spelling folded');
$eq($r('Leads 2.0/C/reference/x.jpg')['lifecycle'], 'SRC', 'legacy reference folder is SRC');
$eq($r('Leads 2.0/C/Gangsheets/sheet.png')['lifecycle'], 'GS', 'gangsheet folder');
$eq($r('Leads 2.0/C/Mockups/front.png')['lifecycle'], 'MOCK', 'mockup folder');
$eq($r('Leads 2.0/C/Documents/invoice.pdf'), null, 'documents are not indexed');
$eq($r('Leads 2.0/C/Artworks/AW-X1-0001-WRK02.png')['version'], 2, 'staged version');
$eq($r('Leads 2.0/C/Artworks/AW-X1-0001-FNLA-THUMB.png')['is_thumb'], 1, 'thumb copy flagged');
$t = $r('Leads 2.0/C/references/REF-000012.txt');
$eq([$t['lifecycle'], $t['kind']], ['REF', 'text'], 'word-only brief');
$eq($r('Leads 2.0/C/Artworks/notes.txt')['kind'], 'file', 'other txt is a file');
$eq($r('PO/Acme_Inc/ORD03-01-11-26/AW-AC01-0004-GS01.png')['entity_name'], 'Acme Inc', 'PO customer');
// headers
$png = "\x89PNG\r\n\x1a\n" . pack('N', 13) . 'IHDR' . pack('NN', 4500, 5400) . "\x08\x06\x00\x00\x00" . pack('N', 0) . pack('N', 9) . 'pHYs' . pack('NN', 11811, 11811) . "\x01" . pack('N', 0);
$eq(vault_read_header($png), ['width' => 4500, 'height' => 5400, 'dpi' => 300, 'alpha' => true], 'png header');
$jpg = "\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x01\x00\x48\x00\x48\x00\x00\xff\xc0\x00\x11\x08\x02\x58\x03\x20\x03";
$eq(vault_read_header($jpg), ['width' => 800, 'height' => 600, 'dpi' => 72, 'alpha' => false], 'jpeg header');
echo $fail ? "$fail failed\n" : "all passed\n";
exit($fail ? 1 : 0);
