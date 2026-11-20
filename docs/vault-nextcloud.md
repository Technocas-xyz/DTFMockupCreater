# Vault: data straight from Nextcloud

Since 2026-11-20 (owner's decision: "Printshop only for the design, the data comes
from Nextcloud") the Design Studio Vault reads Nextcloud itself. Printshop's Artwork
Vault is still the visual reference (`src/components/vault/` is a port of its screens),
but no Vault screen reads Printshop's index any more.

## How it works

| Piece | What it does |
|---|---|
| `api/vault/lib.php` | Index (SQLite at `/var/lib/dtf-vault/index.sqlite`, volume `vault-index`), WebDAV helpers, Printshop's file rules ported (type code from the name `AW-<CLIENT>-<NNNN>-<TYPE>`, else from the folder), header reader. |
| `api/vault/sync.php --loop` | Service `vault-sync`. Full PROPFIND of `NEXTCLOUD_WATCH_FOLDERS` (`Leads 2.0`, `PO`) on start and every 60 min (about 2–5 min per walk), removes files Nextcloud no longer has; a WebDAV SEARCH for changed files every 20 s in between. |
| `api/nc-vault.php` | Everything the screens read and write. |

Each fact on screen and where it comes from:

- **Name, folder, customer, date, size, type:** Nextcloud's file properties. The customer name is the customer folder's name without its date stamp (`261120_Rosangel_Chacon` → "Rosangel Chacon").
- **Pixel size:** Nextcloud's own photo metadata (`nc:metadata-photos-size`).
- **Resolution and transparency:** read from the first 128 KB of the file (HTTP Range) the first time it is listed, then kept.
- **Thumbnails:** Nextcloud previews, cached on the volume.
- **Type, status, production-ready:** worked out from the file's name and folder by the same rules Printshop uses.
- **Staff edits:** the design name, garment, colour, view, gang sheet designs / qty / utilization, status, QA, Mark as Final and reference type / summary / themes / text are written **onto the Nextcloud file** as WebDAV properties in the namespace `https://decoinks.com/ns/vault` (`dk:`). The index only mirrors them.
- **Word-only references:** "New Reference" writes `references/REF-000123.txt` in the customer's folder. The file's body is the brief.
- **Trash:** a WebDAV MOVE to `Trash/<customer folder>/<YYYY-MM>/`, the same bin Printshop uses.

## What is not here

- **Agent, sales order, PO status and LMS / customer** are Printshop records, so they are not on these screens.
- **Counts follow Nextcloud, not Printshop.** On 20 Nov Printshop's index still listed files that Nextcloud no longer has.
- **Printshop's own index doesn't see these edits.** A status, Mark as Final or a design name set in the Design Studio lives on the Nextcloud file; Printshop keeps its own copy and won't show it.

## Still through Printshop (`api/central-artwork.php`)

- **The Artwork Editor's save-back.** Printshop names and files the new WRK version. `nc-vault.php?action=ps_ids` finds Printshop's id for a file by its path. A file Printshop has not indexed yet opens read-only.
- **Task Management's artwork links.** Tasks store Printshop's asset id. Files Printshop doesn't know are not sent, and the user is told so.
- **Import Files.** Printshop picks the design number and the folder. `action=ps_entity` turns a customer folder into Printshop's customer key.

## Running and testing

```bash
docker compose up -d app vault-sync          # app + the sync service
docker compose logs -f vault-sync            # "full scan: … entries" on start
npm test                                     # front-end tests (Vitest)
docker run --rm -v "$PWD/api":/api:ro php:8.2-cli php /api/vault/tests/classify.test.php
```
