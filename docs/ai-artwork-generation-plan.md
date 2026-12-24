# AI Artwork Generation: Architecture Review and Implementation Plan

Status: steps 1 and 2 (inspection and plan). No code has been written yet.
Reference designs: Collage Generation, Collage Processing and Publishing Studio screens supplied by the owner.

## 1. Existing architecture (what we reuse)

| Area | What exists | Reuse decision |
|---|---|---|
| Frontend | React 18 + Vite, plain CSS per page, no router. `App.jsx` switches on `currentPage`; nav is `Sidebar.jsx` `menuItems`; access is `page_access` (`UserManagement.jsx` `ALL_PAGES`). | Add pages the same way. New group in the sidebar. |
| API client | `utils/apiConfig.js` `detectApiBase()`, `utils/authFetch.js` (Bearer token, SSO retry), polling with `setTimeout` (`PrintReadyBatch.jsx`). | Reuse unchanged. |
| UI pieces | Vault list/filter/pagination (`components/vault/*`), status pills and modal (`PrintReadyBatch`), zoom and pan (`BGRemover.jsx`), icons (`vault/icons.jsx`). No toast, no fullscreen helper, no shared table component. | Extract a small shared `studio/` kit (table, pager, bulk bar, preview panel with zoom, fullscreen, pill, toast). |
| Backend | Flat PHP 8.2 scripts, action dispatch, `requireAuth()` + `page_access` check. | New `api/collage.php` following `print-ready.php`. |
| Database | PostgreSQL, schema `dtf`, additive `CREATE TABLE IF NOT EXISTS` in `db.php` `initDatabase()`. No audit, job, cost or collage tables. | Add tables in the same style. |
| Storage | Nextcloud via WebDAV (`api/vault/lib.php`, `central-artwork.php`), naming `AW-XXXX-0001-<TYPE>`, versions never overwrite. Local volumes for service data. | Final artworks go to the Vault with existing naming. Collage and intermediate files go to a new volume `collage-data`, indexed in Postgres. |
| Processing | `print-ready-service` (FastAPI, single worker, Real-ESRGAN CPU, `batch.py` queue with chunks and QA). PhotoCraft QA via `PHOTOCRAFT_QA_URL/KEY`. | Reuse its Real-ESRGAN and sizing steps through its HTTP API. Do not add AI generation to it (one worker, 6 GB limit). |
| Secrets | Container env via compose and `.env`. | Add `OPENAI_API_KEY` the same way. Server-side only. |
| Background | `vault-sync` is a separate compose service running a PHP CLI loop. | New `collage-worker` compose service. |

Gaps found: none of Trend Research, Weekly Niche Plan, Collage Generation, Collage Processing or Publishing Studio exists. "Mockup Studio" maps to the existing `mockupv2` page. There is no QA state of Pass / Fail / NYD today, and no cost or audit tracking.

## 2. Verified OpenAI facts (checked against official docs)

- Batch API accepts `/v1/images/generations` and `/v1/images/edits`, 50% discount, 24 h window, 200 MB input file, `custom_id` per request, one model per input file ([Batch guide](https://developers.openai.com/api/docs/guides/batch)).
- The Batch guide names batch support for `gpt-image-2.5-sunburst` and `gpt-image-2.5-flare`. It does not name 2.6.
- The model pages for [`gpt-image-2.6-sunburst`](https://developers.openai.com/api/docs/models/gpt-image-2.6-sunburst) and [`gpt-image-2.6-flare`](https://developers.openai.com/api/docs/models/gpt-image-2.6-flare) list Batch as "Not supported". Both support `images/generations` and `images/edits`.
- Pricing on those pages is per token: image output $30 / 1M, image input $8 / 1M, text input $5 / 1M (2.6 pages). We store prices in a table, not in code.

Consequence: your default of "Flare 2.6, Batch" is not supported according to the current docs. The design below keeps Batch as the default mode but makes it a per-model capability flag. When a model is flagged non-batch, the worker uses a rate-limited synchronous queue for that model. The flag is set by a "Verify models" action that checks the live project (see section 9), not by assumption. The Sunburst 2.5 and Flare 2.5 models can use Batch today.

## 3. Components

```
Browser (React pages)
   |  Bearer token
api/collage.php  ── auth, page_access, audit, reads, user actions, file streaming
   |  Postgres (dtf schema)         \
collage-worker (new container, Python)
   |-- adapters/openai_images.py   (generate, edit, batch submit/poll/fetch)
   |-- adapters/openai_text.py     (Astra, Responses API; model id from settings)
   |-- pipeline: plan -> sunburst -> crop -> flare -> final crop -> QA -> upscale -> handoff
   |-- reconciler loop (batch status, uncertain submissions, retries)
   |-- calls print-ready service (Real-ESRGAN) over HTTP
   |-- writes final files to Vault (existing WebDAV conventions)
```

Business logic (planning, grouping, cropping, state machine) is separate from the OpenAI adapters. Adapters are the only code that knows endpoints and parameters.

## 4. Database (schema `dtf`, additive)

| Table | Purpose |
|---|---|
| `ai_settings` | Key/value JSON: model ids per role, enabled modes, sizes, qualities, densities, concurrency, budgets. |
| `ai_model_capabilities` | Per model: verified_at, available, supports_batch, supports_edits, sizes, qualities (result of "Verify models"). |
| `ai_pricing` | model, metric (text_in, image_in, image_out, cached), mode (sync/batch), usd_per_million, effective_from. |
| `ai_plans` | Plan ID, niche, sub_niche, nano_niche, trend_type, evidence (JSONB with sources), audience, style, artwork_count, density, prompt, model, quality, mode, est_cost, status, approved_by/at, created_by. |
| `ai_plan_boards` | One row per planned collage: grid rows/cols, cell aspect, background, prompt, planned artwork IDs. |
| `ai_jobs` | One row per paid unit of work (`kind` = astra / sunburst / flare / flare_single). State machine fields, `idempotency_key` UNIQUE, `submission_state`, batch_id, openai_request_id, attempts, next_attempt_at, error log reference, timings, `is_test`. |
| `ai_job_events` | Append-only event and error log per job. |
| `ai_usage` | Actual usage per API call: text_in, image_in, image_out tokens, cost USD (computed from `ai_pricing` at call time), duration, request id. |
| `ai_artworks` | Permanent artwork ID (`AWG-000001`), plan_id, board_id, cell index, current stage, flags, `qa_status` (Pass/Fail/NYD), destination, deleted_at. |
| `ai_files` | Every file, never overwritten: artwork_id or job_id, role (`sunburst_collage`, `sunburst_crop`, `flare_reference`, `flare_collage`, `flare_crop`, `upscaled`, `print_ready`, `thumbnail`), path, sha256, width, height, bytes, version, parent_file_id. |
| `ai_artwork_links` | Lineage: sunburst artwork to flare artwork, flare cell to source cell, group order within each Flare collage. |
| `ai_audit_log` | user, action, entity, before/after, IP, time. |

Test records carry `is_test = true` and are hidden by default, shown with a "TEST" pill, and excluded from cost reports.

## 5. State machine

`Planned → Awaiting Approval → Approved → Sunburst Queued → Sunburst Processing → Sunburst Completed → Cropping → Flare Queued → Flare Processing → Flare Completed → Final Cropping → Ready for Processing → Completed`, with `Failed` and `Manual Review Required` reachable from any step. Transitions go through one function that checks the allowed previous state and writes an `ai_job_events` row.

## 6. Duplicate-payment protection

1. Before any paid call, insert the `ai_jobs` row with a deterministic `idempotency_key` (plan, board, stage, attempt group) and `submission_state = 'preparing'`.
2. Batch: write the JSONL to disk, set `submission_state = 'submitting'`, upload and create the batch with `metadata.job_key = idempotency_key`, then store `batch_id` and set `submitted`.
3. Recovery after a crash while `submitting`: list recent batches and match `metadata.job_key`. If found, adopt it. If not found, it is safe to resubmit once (nothing was created).
4. Synchronous calls have no server-side idempotency. If the process dies between request and response, the job becomes `Manual Review Required` with reason "submission uncertain". It is never retried automatically. An operator can confirm "resubmit".
5. Retries with exponential backoff apply only to responses that prove nothing was charged (HTTP 429 and 5xx before body, connection refused). Timeouts after the request was sent are treated as uncertain.
6. Budget check runs before submission using estimated cost, and again on actual cost after completion.

## 7. Cropping and Flare grouping

- Sunburst prompt fixes the grid (rows x cols), equal cells, a flat uniform background, a gutter between cells, and no borders or mockups. The plan stores the same geometry, so crop boxes come from the plan, not guessed.
- Validation per cell: measure the content bounding box against the cell. Flag `clipped` (content touches cell edge), `empty` (almost no content), `overlap` (content crosses gutter), `misplaced` (content centre far from cell centre). Count of non-empty cells must equal the expected count, otherwise the board goes to Manual Review.
- Crops are taken from the original file at native resolution, as lossless PNG. The collage file is never modified.
- Background handling uses the existing print-ready steps, not PhotoCraft.
- Flare grouping: chunks of up to 8 in fixed order (ordered by Sunburst cell index). 16 → 2, 24 → 3. A remainder group of N < 8 uses a grid sized for N, with no filler prompt. Each Flare board stores `source_artwork_ids[]` in order. An "individual mode" setting sends one source per request.
- Flare outputs are cropped using the grid for that group size and mapped back by position to `source_artwork_ids`.

## 8. Replacing PhotoCraft with in-house checks

You asked to use built-in functions and avoid PhotoCraft. The plan:

- Resolution, aspect ratio, transparency / flat background, edge clipping, empty content, and similarity to the source crop (perceptual hash and colour histogram) are computed in the worker.
- Output is `qa_status`: Pass, Fail, or NYD (not yet decided), with the individual check results stored as JSON. Operators can override in the preview panel, as in your Output Queue design.
- Upscaling and print sizing call the existing Real-ESRGAN and sizing code in `print-ready-service`.
- Auto-publishing is off: nothing leaves `Completed` for Publishing unless `qa_status = Pass`.
- The Vault handoff, naming (`AW-…-WRK/FNL`) and the existing PhotoCraft path remain available later as an optional toggle, off by default.

## 9. API integration and security

- `OPENAI_API_KEY` is read from the container environment only. It is never returned by any endpoint, never logged, and error bodies are scrubbed before storage.
- "Verify models" calls `GET /v1/models` with the project key and records which of the configured model ids exist, then runs a tiny probe per mode only when an operator clicks it (it costs money, so the cost is shown first).
- Astra uses the Responses API with a configurable model id (default shown in your screen: `GPT-6.3 Astra`; I will not hardcode an id). Trend evidence comes from tool-based web search and is stored with source URLs. A plan with no evidence is blocked from approval.
- Permissions: new page ids `trend`, `nichplan`, `collagegen`, `collageproc`, `publishing`. Mutating actions require role `editor` or higher. Settings, budgets and delete need `admin`. Every mutation writes `ai_audit_log`.

## 10. UI mapping

New sidebar group "AI Artwork Studio", using the existing sidebar styling:

| Menu item | Content |
|---|---|
| Trend Research | Astra research results with evidence and sources. |
| Weekly Niche Plan | Plans: edit prompt, count, density, cost estimate, Approve and Send to Sunburst, reject. |
| Collage Generation | Your screen: Sunburst Concept Queue, Flare Redraw Queue, right preview panel with zoom and niche info. Settings row: decision model, image model, quality, mode, board size. |
| Collage Processing | Your screen: Input Queue (collages) and Output Queue (individual artworks) with QA dropdown and send actions. |
| Mockup Studio | Links to the existing Mockup Preview. |
| Publishing Studio | Your screen. Needs your decision on destinations (see questions). |

Every queue gets search, filters, sorting, pagination, bulk selection, retry, delete and restore (soft delete), fullscreen preview and zoom. Columns follow your lists; the designs omit Job ID, Model, Quality, Cost and Processing time, so I will add those as extra columns that can be hidden.

## 11. Delivery order (matches your steps)

1. This document.
2. DB tables, settings, pricing, audit, `api/collage.php` skeleton, sidebar registration, shared UI kit.
3. Astra planning and Weekly Niche Plan page.
4. Sunburst adapter, batch and sync paths, queue page, gallery storage.
5. Cropping with validation.
6. Flare grouping and adapter.
7. Final crop, QA, upscale, Vault handoff, Collage Processing page.
8. Reconciler, retries, budgets, cost reports, monitoring.
9. End-to-end test with a small real batch (a few cents) before any large run.

## 12. Open questions

1. Is `OPENAI_API_KEY` available for the server, and can the project run the verify step? Without it nothing paid can be tested, and I will not simulate responses.
2. Flare 2.6 has no Batch support in the docs. Accept synchronous (rate-limited queue) for Flare 2.6, or use Flare 2.5 in Batch? The default is configurable either way.
3. Where should final artworks live: the Nextcloud Vault (existing `AW-…` naming) or only the new volume until Publishing?
4. Publishing Studio destinations (Decoinks, Trendsteez, Publishing Vault): do APIs for these exist, or should this phase stop at "Ready to Publish" status?
5. The Astra model id and whether web search is enabled on your project.

## 13. Decisions (21 Dec 2026)

- Batch only. If a configured model has no Batch support, its fallback is used (`gpt-image-2.6-*` falls back to `gpt-image-2.5-*`). If neither supports Batch, generation does not start. Enforced in `collageEffectiveModel()` in `api/collage.php`; the setting cannot be switched to synchronous from the API.
- Publishing Studio is built inside this system (statuses Not Ready / Ready to Publish / In Process / Published are in `ai_artworks`). External destinations are out of scope for now.
- The owner supplies `OPENAI_API_KEY` in `./.env` (passed through `docker-compose.yml`). Astra model id is set in Settings, not hardcoded.
- Final storage is still to be confirmed (Vault vs. `collage-data` volume). Default until then: `collage-data` volume, Vault handoff added later.

## 14. Progress

- Step 6 done (verified offline, needs a live run): `collage-worker/worker/batching.py` (Batch logic shared with Sunburst), `flare.py`, `api/collage/flare.php`, Flare Redraw Queue and Flare preview on the Collage Generation page.
  - Endpoint `/v1/images/edits` in Batch. Body: model, prompt, `images` (each crop as a PNG base64 data URL, in fixed order), size, quality, `n: 1`, png, opaque. References are read from disk and checked against their recorded sha256 before sending; a changed file sends the job to review. Batches are capped at 180 MB (OpenAI limit 200 MB).
  - Model: the configured Flare model if Batch-capable, else its fallback (2.6 → 2.5 today).
  - Grouping per source collage: accepted crops (`Cropped`) in cell order, chunks of `flare.group_size` (8). 16 → 8+8, 24 → 8+8+8, 12 → 8+4. A short group uses the grid for its size and the prompt tells the model to leave the spare cells empty. Individual mode: one design per request (`flare_single`, 1920x1920).
  - Default grids per group size (1–8) are in `flare.py DEFAULT_GRIDS`, overridable with `flare.grids`; all within 2560x1440 worth of pixels.
  - Traceability: `request_payload.sources` (position, artwork, crop file id, sha256), one `flare_reference` file row per source pointing at the exact crop version, and `ai_artwork_links` (source artwork, Flare job, position).
  - Auto-forward: a collage whose crops are all clean is sent once (`flare.auto_queue`). If any crop is in review it waits, so groups stay whole. Operators can always use Send to Flare / Send individually.
  - Results: original Flare collage stored as `flare-collage-v<N>.png` + preview; job `Flare Completed`; source artworks `Flare Completed`. Cost includes image input tokens.
  - Retry creates a new job with the same references and positions (`retry_of`). Delete releases unfinished artworks back to `Cropped`.
  - Plan status now follows Flare once a collage has Flare jobs.
  - Verified here: the shared Batch module re-ran all 30 Sunburst scenarios, 21 crop checks and the step 4/5 SQL; 39 Flare checks (grouping 8 / 8+4 / 7 with an empty cell / individual, review gate, no double send, edits batch content, byte-identical references, results, cost, tampered reference, sizes); every flare.php statement.
- Step 5 done (verified offline): `collage-worker/worker/cropping.py` (image logic), `crop_stage.py` (worker stage), `api/collage/crops.php`, crop review in the Collage Generation preview panel.
  - Job states: `Sunburst Completed` → `Cropping` → `Cropped` | `Manual Review Required`. Artwork stages: `Cropped`, `Manual Review Required`, `Excluded` (operator).
  - Geometry: the plan's grid, then each inner boundary moves to the middle of the nearest blank gutter (within `crop.search_pct` of a cell), so a drifted grid still crops cleanly.
  - Checks per cell: `empty`, `clipped_<side>` (touches the sheet edge), `overlap_<side>` (runs into a neighbour), `off_center` (warning only). Collage checks: found count vs expected, returned image aspect vs requested size, checksum of the stored collage.
  - A suspect grid (wrong aspect, or more than half the cells bad) sends every artwork to review. An otherwise sound collage with empty cells goes to review as a collage, but its clean crops stay `Cropped`.
  - Crops are cut from the original pixels (no resize, lossless PNG, alpha kept) and saved as `crops/<AWG>-<sha10>.png` with a WebP preview. `ai_files` row: role `sunburst_crop`, `parent_file_id` = the collage, `meta` = cell / content / crop boxes, flags, options. Re-crops add versions; old ones stay.
  - Re-crop (optional padding / background tolerance) is refused once any artwork of that collage is in Flare.
  - Verified here: 24 image checks on synthetic collages (drift, empty, overlap, clipped, off-centre, 24-grid, partial grid, wrong size, off-white noisy background, transparency), 21 database checks (storage, hashes, pixel identity, versions, override, Flare lock, crash recovery, corrupted file), and every crops.php statement.
- Step 4 done (code complete, needs a live run): `collage-worker/worker/sunburst.py`, `storage.py`, `imaging.py`, `api/collage/sunburst.php`, Collage Generation page with zoomable/fullscreen preview.
  - Queued jobs are grouped (same model, up to `queue.batch_size`) into one JSONL file → `POST /v1/files` → `POST /v1/batches` (`/v1/images/generations`, 24h). At most `queue.concurrency` batches in flight.
  - Request body: model, prompt, size, quality, `n: 1`, `output_format: png`, `background: opaque`. Size is checked against the documented limits (multiples of 16, ≤3840 edge, 1:3–3:1, 655,360–8,294,400 px) before sending.
  - The batch carries `metadata.submission_key`. If the create reply is lost, the worker lists batches and adopts the match; after 4 checks with no match the jobs go to Manual Review and are never recreated.
  - Results are mapped by `custom_id` (= job code). Each line is stored once (job must still be `Sunburst Processing`). Expired / rate-limited / server-error requests are re-queued with exponential backoff up to `queue.max_attempts`; moderation and other request errors fail without retry.
  - Original collage stored as `gallery/collages/<PLAN>/<JOB>/sunburst-collage-v<N>.png` plus a WebP preview; `ai_files` keeps sha256, size and dimensions. Files are never overwritten.
  - Cost per collage = configured batch prices × text/image input and image output tokens from the response `usage`.
  - Daily / monthly budgets are checked before each batch; per-collage limit per job.
  - Retry creates a new regeneration job (`is_regeneration`, `parent_job_id`); the failed job is kept.
  - Verified here: 30 worker scenarios against real PostgreSQL with a simulated OpenAI, and every SQL statement in plans.php / sunburst.php. Not verified: PHP runtime, a real OpenAI batch.
- Step 3 done (code complete, needs a live run): `collage-worker/` (Python worker, `planning.py`, `astra.py`, `openai_client.py`), `api/collage/plans.php` (research runs, plan list/edit/approve/reject/delete/restore, estimates, budget checks), pages Trend Research and Weekly Niche Plan, Settings dialog.
  - Astra runs as one background-mode Responses request with the `web_search` tool and a strict JSON schema. Plans whose evidence links are not among the sources the search tool returned are discarded. Duplicate niches and designs (last 90 days) are skipped.
  - Astra's text cost excludes per-call web search fees; the call count is recorded in `ai_usage.tool_calls`.
  - Approving a plan creates one `sunburst` job per collage (state `Sunburst Queued`, unique idempotency key). Nothing consumes them until step 4.
  - Verified here: planning logic, adapter retry rules, cost maths, frontend build. Not verified here: PHP (no runtime), SQL against PostgreSQL, a real OpenAI call.
- Step 2 done: `api/collage/schema.php` (tables, defaults), `api/collage.php` (bootstrap, settings, prices, audit), sidebar group, access ids, status page. Not yet run against a database.
