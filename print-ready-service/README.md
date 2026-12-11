# Print Ready service

This service does the server-side processing behind the studio's **Print Ready** page. It runs on CPU only.

```
Browser (Print Ready page) ──► api/print-ready.php ──► print-ready:8000 (this service)
      checks the session + page access ┘          internal Docker network only
```

## What it does

The page shows the 8 steps in this order. The pipeline runs them in the order that gives the best quality: it plans the size first, removes noise before enlarging, and resamples exactly once.

| # | Step | How |
|---|------|-----|
| 1 | Inspection | Pixel size, real alpha usage, canvas-edge transparency, a baked-in checkerboard, sharpness (Laplacian variance), noise (Immerkær σ), JPEG blockiness, edge anti-aliasing and halos, finest stroke width |
| 2 | AI upscaling | Real-ESRGAN `realesr-general-x4v3` on CPU in tiles, blended with its weak-denoise twin based on the measured noise. Runs only when an enlargement of more than 1.25× is needed. |
| 3 | Restoration | OpenCV non-local means for noise and JPEG blocks, at a strength taken from inspection. SwinIR colour JPEG repair is optional. A luminance-only unsharp mask runs after resizing. |
| 4 | Edges | Recolours semi-transparent halo pixels, smooths jagged edges within one source pixel of the original, clears alpha dust, and removes specks that can't print |
| 5 | Colour | Brightness, contrast, saturation and vibrance (neutral by default), optional auto levels. Embedded profiles are converted to sRGB, and the output is tagged sRGB. Optional soft-proof against a printer ICC profile. |
| 6 | Print sizing | Uses the target width or height. With no size, the width is locked to 10.75" and the height is proportional. Default 300 PPI. Pixels within 1% of the target are left alone. |
| 7 | DTF | Builds a white underbase from alpha with a choke, optional spread, checks for minimum line and dot sizes, checks underbase coverage, and verifies transparency |
| 8 | Export | RGBA PNG (optional TIFF) with PPI and an sRGB profile, plus a grayscale underbase PNG. Each file is re-opened and validated. |

### How the original artwork is protected

- **Alpha stays separate:** the alpha channel never goes through a neural network. It's resized with anti-ringing Lanczos, so the silhouette stays the original silhouette.
- **Nothing is removed by colour:** a black outline next to transparency can't be treated as background.
- **Preservation guard:** the Real-ESRGAN output is compared back against the source. Any area that changed more than restoration would explain falls back to a plain enlargement.
- **Opaque pixels keep their colour:** halo repair only changes semi-transparent fringe pixels, so deliberate white or black outlines stay as drawn.

## Batches (Print Ready Batch page)

A batch is a fixed list of Vault assets, read through `http://app/api/nc-vault.php` with the same tabs and filters as the Vault page, split into chunks (25 by default). The service sends its own User-Agent, because the studio's `.htaccess` blocks `python`, `curl` and bot agents. You run each chunk when you choose. Every image goes through these stages:
1. downloaded;
2. QA-checked by the PhotoCraft QA API;
3. made print ready with the standard settings (10.75" wide, 300 PPI);
4. QA-checked again.

Results are stored in `/data/batches/<id>/`: `batch.json`, a full report per image, and before/after previews. You can also export them as CSV with every QA check before and after. The full-size print files aren't kept. The PHP proxy passes the QA key along with each run, and the service holds it only in memory. After a restart, a running batch shows as paused; press Run to continue.

## Performance (CPU)

Real-ESRGAN costs about 30–50 s per source megapixel. If a source above `AI_MAX_INPUT_MP` (default 4 MP) needs enlarging, Lanczos is used instead, and the report says so. Jobs run one at a time, and the rest wait in a queue.

## Configuration (environment)

| Variable | Default | Meaning |
|---|---|---|
| `PRINT_READY_TOKEN` | empty | Shared secret checked on every request except `/health`. Set the same value for `app`. |
| `AI_MAX_INPUT_MP` | 4 | Largest source that is AI-upscaled |
| `SWINIR_MAX_INPUT_MP` | 1 | Largest source restored with SwinIR (when selected). It takes minutes per MP on CPU. |
| `MAX_INPUT_MP` / `MAX_OUTPUT_MP` | 120 / 150 | Pixel limits |
| `MAX_UPLOAD_MB` | 300 | Upload limit (same as PHP) |
| `JOB_TTL_HOURS` | 24 | Finished jobs and their files are deleted after this |
| `TILE_SIZE` | 256 | Model tile size |

Printer ICC profiles go in `profiles/`. See the README in that folder.

## Tests

```
pip install torch --index-url https://download.pytorch.org/whl/cpu
pip install -r requirements.txt pytest httpx
MODEL_DIR=/path/to/models DATA_DIR=/tmp/pr pytest -q
```

Without `MODEL_DIR` the AI test is skipped. Everything else still runs.
