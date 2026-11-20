# Vault screens: endpoints the Design Studio needs from Printshop

Written 2026-11-20 for the Vault rebuild (`src/components/vault/`). Nothing in
`/root/decoinks` was changed. This is the list of routes to add there.

## Why these are needed

The Design Studio reaches Printshop only through `api/central-artwork.php`. That bridge
signs a **vault token** (`purpose: design-studio-vault`, `user_id: null`) and calls the
`/api/artworks/studio/*` routes, which sit *ahead of* `verifyToken` in
`backend/src/modules/artworks/artworks.routes.js`.

The Printshop Vault screens read `/api/artworks/vault/*`, which sit *behind*
`verifyToken` (a signed-in Printshop user). The vault token cannot reach them.

What the Design Studio already calls (all working before this rebuild):

| Bridge action | Printshop route |
|---|---|
| `vault` | `GET /studio/vault` → `vault.list()` (general list, page cap 60, min 12) |
| `facets` | `GET /studio/vault/facets` |
| `revision` | `GET /studio/vault/revision` |
| `thumb` | `GET /studio/thumb` |
| `handoff` | `GET /studio/handoff` |
| `pieces` | `GET /studio/vault/pieces` |
| `upload` | `POST /studio/vault/upload` |
| `trash` | `POST /studio/vault/trash` |
| `content`, `asset`, `save`, `latest` | `/studio/content`, `/studio/asset`, `/studio/save` |

`/studio/vault` already honours `category`, `status`, `qa`, `ready`, `from`, `to`,
`search`, `entity_search`, `entity_key`, `folder`, `order_type`, so the Vault screens
list the right *files* today. The rows are missing what the per-view screens show:
agent, order type, W × H, DPI, transparency, design name, garment / colour / view,
designs / qty / utilization, sales order and PO status, and `sort`.

## Routes to add (all `token` = vault token in the query string, like the existing ones)

Each one is a thin twin of an existing `/vault/*` route: the same service function,
`verifyVaultToken(token)` first, and `studioFilters()` applied to the query so
`export` / `refresh` cannot be passed by the studio. Writes pass `userId = null`
(the vault token carries no user), the same as `/studio/save` today.

The bridge already routes every one of these (`api/central-artwork.php`, section
"Vault screens"). Until Printshop has the route, the bridge returns Printshop's own 404
and the screen says so.

| # | Bridge action | Method + Printshop path | Service call | Response `data` |
|---|---|---|---|---|
| 1 | `view` | `GET /studio/vault/view` | `view.listView(studioFilters(q))` | `{ rows, total, page, limit }` |
| 2 | `stats` | `GET /studio/vault/stats` | `vault.stats(studioFilters(q))` | `{ total_assets, cat_reference, cat_source, cat_wrk, cat_fnl, cat_mockup, cat_pr, cat_gangsheet, … }` |
| 3 | `detail` | `GET /studio/vault/assets/:id` | one row of the `view` query (`WHERE a.id = $1`) | one row, same shape as `view` rows |
| 4 | `links` | `GET /studio/vault/assets/:id/links` | `view.links(id)` | `{ reference, working, final, sales_order, orders[] }` |
| 5 | `details` | `PUT /studio/vault/assets/:id/details` | `view.saveDetails(id, body, null)` | `{ artwork_name, garment, garment_color, view_side, designs, qty, utilization_pct }` |
| 6 | `final` | `POST /studio/vault/final` body `{ ids: uuid[] }` | `move.markFinal(ids, null)` | `{ updated, skipped }` |
| 7 | `move` | `POST /studio/vault/assets/:id/move` body `{ target: 'design'\|'ai'\|'smart'\|'output'\|'order', order_id? }` | `move.moveAsset` / `move.linkOrder` (as `vaultMove` does, but no studio URL is minted for `design`: the studio opens the file itself) | `{ id, status, previous_status }` or `{ id, order_id, order_number }` |
| 8 | `references` | `GET /studio/vault/references` | `refs.listReferences(studioFilters(q))` | `{ rows, total, page, limit, meta }` |
| 9 | `ref_create` | `POST /studio/vault/references` body `{ entity_key \| customer_id, ref_type, summary, customer_text, themes }` | `refs.createText(b, null)`; **new:** resolve `entity_key` (the facets customer key the studio has) to `customer_id` | `{ id, reference_code }` |
| 10 | `ref_save` | `PUT /studio/vault/references` body `{ asset_id \| ref_id, ref_type, summary, customer_text, themes }` | `refs.updateReference(b, null)` | `{ id }` |
| 11 | `ref_move` | `POST /studio/vault/references/:id/move` | `refs.moveReference(id, null)` | `{ id, status, previous_status }` |
| 12 | `export` | `GET /studio/vault/export` | the `vaultExport` CSV, built from `view.listView({...q, export: true})` so it follows the view's filters | `text/csv` |
| 13 | `bulk` | `PATCH /studio/vault/assets/bulk` body `{ ids: uuid[], status?, qa_approved? }` | what `vaultBulkUpdate` does (row menu "Mark finalized" / "Move to archive", the ticked-rows bar) | `{ updated }` |

### Row shape for `view` and `detail`

`studioRow(row)` (what the grid uses now, including `preview_key`, `entity_key`, `folder`)
**plus** these columns from the `artwork-vault.view.js` `COLUMNS` list:

```
created_at, sender_name, lead_id, customer_id, order_id,
width_px, height_px, dpi, has_alpha,
artwork_name, garment, garment_color, view_side, designs, qty, utilization_pct,
so_id, so_number, po_status, sales_agent_name, designer_name, order_type
```

Leave out `thumbnail_url` / `download_url` (they point at Printshop's own
`/api/nextcloud/*`, which the studio cannot call). The studio draws thumbnails from
`?action=thumb&id=…&v=preview_key` and downloads from `?action=content&id=…`.

`view` takes every `/vault/view` parameter: `category, kind, po_status, format, sort
(added_asc|added_desc), status, qa, from, to, search, entity_search, entity_key, folder,
page, limit (5–100)`.

`references` rows: same rule. Drop `thumbnail_url` / `download_url`, keep `asset_id`
so the studio can draw the thumbnail by id.

## Open question for you

Writes through the vault token are logged with `user_id = NULL` in `activity_logs`.
To attribute them, the bridge could forward the Authentik user (`X-authentik-email`,
which nginx already sends to the studio) and Printshop could map it to a user. That
needs an agreed header and a lookup on the Printshop side. Not built.
