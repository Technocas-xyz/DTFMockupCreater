<?php
// AI Artwork Generation tables (Astra plans, Sunburst / Flare jobs, artworks, files, usage).
// Additive and idempotent, same convention as db.php. Called lazily from
// collage.php (and the worker) so other endpoints do not pay for it.

function initCollageSchema(PDO $db): void {
    static $done = false;
    if ($done) return;

    foreach (['ai_plan_seq' => 'PLN', 'ai_job_seq' => 'JOB', 'ai_artwork_seq' => 'AWG', 'ai_batch_seq' => 'BAT'] as $seq => $_) {
        $db->exec("CREATE SEQUENCE IF NOT EXISTS $seq START 1");
    }

    // Settings: JSON value per key. Models, sizes, qualities, densities,
    // concurrency and budgets are all read from here, never from code.
    $db->exec("CREATE TABLE IF NOT EXISTS ai_settings (
        key VARCHAR(100) PRIMARY KEY,
        value JSONB NOT NULL,
        updated_by BIGINT NULL REFERENCES users(id) ON DELETE SET NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )");

    // What the OpenAI project can actually do, per model. source = 'docs' until
    // an operator runs Verify models, then 'live'.
    $db->exec("CREATE TABLE IF NOT EXISTS ai_model_capabilities (
        model VARCHAR(120) PRIMARY KEY,
        role VARCHAR(20) NOT NULL CHECK (role IN ('astra','sunburst','flare')),
        available BOOLEAN NULL,
        supports_batch BOOLEAN NOT NULL DEFAULT FALSE,
        supports_edits BOOLEAN NOT NULL DEFAULT FALSE,
        sizes JSONB NOT NULL DEFAULT '[]'::jsonb,
        qualities JSONB NOT NULL DEFAULT '[]'::jsonb,
        source VARCHAR(10) NOT NULL DEFAULT 'docs' CHECK (source IN ('docs','live')),
        verified_at TIMESTAMPTZ NULL,
        note TEXT NULL
    )");

    // Prices per million tokens. Rows are never edited: a new row with a later
    // effective_from replaces the old price, so past usage can be re-costed.
    $db->exec("CREATE TABLE IF NOT EXISTS ai_pricing (
        id BIGSERIAL PRIMARY KEY,
        model VARCHAR(120) NOT NULL,
        metric VARCHAR(20) NOT NULL CHECK (metric IN ('text_in','text_cached_in','image_in','image_cached_in','image_out','text_out')),
        mode VARCHAR(10) NOT NULL DEFAULT 'standard' CHECK (mode IN ('standard','batch')),
        usd_per_million NUMERIC(12,4) NOT NULL,
        effective_from TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_by BIGINT NULL REFERENCES users(id) ON DELETE SET NULL
    )");
    $db->exec("CREATE INDEX IF NOT EXISTS ix_ai_pricing_lookup ON ai_pricing(model, metric, mode, effective_from DESC)");

    // Astra plan. One plan = one niche direction; its boards are the collages to generate.
    $db->exec("CREATE TABLE IF NOT EXISTS ai_plans (
        id BIGSERIAL PRIMARY KEY,
        code VARCHAR(20) NOT NULL UNIQUE DEFAULT ('PLN-' || lpad(nextval('ai_plan_seq')::text, 6, '0')),
        category VARCHAR(120) NULL,
        niche VARCHAR(200) NOT NULL,
        sub_niche VARCHAR(200) NULL,
        nano_niche VARCHAR(200) NULL,
        trend_type VARCHAR(60) NULL,
        collage_type VARCHAR(60) NULL,
        evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
        audience TEXT NULL,
        art_style TEXT NULL,
        artwork_count INTEGER NOT NULL DEFAULT 0 CHECK (artwork_count >= 0),
        density INTEGER NOT NULL DEFAULT 8,
        prompt TEXT NULL,
        model VARCHAR(120) NULL,
        quality VARCHAR(20) NULL,
        estimated_cost_usd NUMERIC(12,4) NULL,
        concept_fingerprint VARCHAR(64) NULL,
        status VARCHAR(30) NOT NULL DEFAULT 'Planned',
        week_of DATE NULL,
        astra_job_id BIGINT NULL,
        is_test BOOLEAN NOT NULL DEFAULT FALSE,
        created_by BIGINT NULL REFERENCES users(id) ON DELETE SET NULL,
        approved_by BIGINT NULL REFERENCES users(id) ON DELETE SET NULL,
        approved_at TIMESTAMPTZ NULL,
        deleted_at TIMESTAMPTZ NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )");
    $db->exec("CREATE INDEX IF NOT EXISTS ix_ai_plans_status ON ai_plans(status) WHERE deleted_at IS NULL");
    $db->exec("CREATE INDEX IF NOT EXISTS ix_ai_plans_fp ON ai_plans(concept_fingerprint)");

    // One row per planned collage (a Sunburst board).
    $db->exec("CREATE TABLE IF NOT EXISTS ai_plan_boards (
        id BIGSERIAL PRIMARY KEY,
        plan_id BIGINT NOT NULL REFERENCES ai_plans(id) ON DELETE CASCADE,
        board_no INTEGER NOT NULL,
        density INTEGER NOT NULL,
        grid_cols INTEGER NOT NULL,
        grid_rows INTEGER NOT NULL,
        size VARCHAR(20) NOT NULL,
        background VARCHAR(60) NOT NULL DEFAULT 'flat-white',
        prompt TEXT NOT NULL,
        UNIQUE (plan_id, board_no)
    )");

    // One row per paid or long-running unit of work. idempotency_key is what
    // stops a recovered job from being paid for twice.
    $db->exec("CREATE TABLE IF NOT EXISTS ai_jobs (
        id BIGSERIAL PRIMARY KEY,
        code VARCHAR(20) NOT NULL UNIQUE DEFAULT ('JOB-' || lpad(nextval('ai_job_seq')::text, 6, '0')),
        kind VARCHAR(20) NOT NULL CHECK (kind IN ('astra','sunburst','flare','flare_single')),
        plan_id BIGINT NULL REFERENCES ai_plans(id) ON DELETE SET NULL,
        board_id BIGINT NULL REFERENCES ai_plan_boards(id) ON DELETE SET NULL,
        parent_job_id BIGINT NULL REFERENCES ai_jobs(id) ON DELETE SET NULL,
        state VARCHAR(30) NOT NULL DEFAULT 'Planned',
        model VARCHAR(120) NULL,
        requested_model VARCHAR(120) NULL,
        quality VARCHAR(20) NULL,
        size VARCHAR(20) NULL,
        density INTEGER NULL,
        idempotency_key VARCHAR(120) NOT NULL UNIQUE,
        submission_state VARCHAR(20) NOT NULL DEFAULT 'none'
            CHECK (submission_state IN ('none','preparing','submitting','submitted','uncertain','done')),
        openai_batch_id VARCHAR(80) NULL,
        openai_file_id VARCHAR(80) NULL,
        openai_request_id VARCHAR(120) NULL,
        custom_id VARCHAR(120) NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TIMESTAMPTZ NULL,
        locked_by VARCHAR(80) NULL,
        locked_until TIMESTAMPTZ NULL,
        estimated_cost_usd NUMERIC(12,4) NULL,
        actual_cost_usd NUMERIC(12,4) NULL,
        request_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        review_reason TEXT NULL,
        is_regeneration BOOLEAN NOT NULL DEFAULT FALSE,
        is_test BOOLEAN NOT NULL DEFAULT FALSE,
        submitted_at TIMESTAMPTZ NULL,
        completed_at TIMESTAMPTZ NULL,
        duration_ms BIGINT NULL,
        created_by BIGINT NULL REFERENCES users(id) ON DELETE SET NULL,
        deleted_at TIMESTAMPTZ NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )");
    $db->exec("CREATE INDEX IF NOT EXISTS ix_ai_jobs_work ON ai_jobs(state, next_attempt_at) WHERE deleted_at IS NULL");
    $db->exec("CREATE INDEX IF NOT EXISTS ix_ai_jobs_batch ON ai_jobs(openai_batch_id)");
    $db->exec("CREATE INDEX IF NOT EXISTS ix_ai_jobs_plan ON ai_jobs(plan_id)");

    // Append-only log of what happened to a job, including errors.
    $db->exec("CREATE TABLE IF NOT EXISTS ai_job_events (
        id BIGSERIAL PRIMARY KEY,
        job_id BIGINT NOT NULL REFERENCES ai_jobs(id) ON DELETE CASCADE,
        at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        level VARCHAR(10) NOT NULL DEFAULT 'info' CHECK (level IN ('info','warn','error')),
        from_state VARCHAR(30) NULL,
        to_state VARCHAR(30) NULL,
        message TEXT NOT NULL,
        detail JSONB NULL
    )");
    $db->exec("CREATE INDEX IF NOT EXISTS ix_ai_job_events_job ON ai_job_events(job_id, at)");

    // Actual usage per API call (or per batch line), costed from ai_pricing when recorded.
    $db->exec("CREATE TABLE IF NOT EXISTS ai_usage (
        id BIGSERIAL PRIMARY KEY,
        job_id BIGINT NOT NULL REFERENCES ai_jobs(id) ON DELETE CASCADE,
        role VARCHAR(20) NOT NULL CHECK (role IN ('astra','sunburst','flare')),
        model VARCHAR(120) NOT NULL,
        mode VARCHAR(10) NOT NULL DEFAULT 'batch',
        custom_id VARCHAR(120) NULL,
        text_in_tokens BIGINT NOT NULL DEFAULT 0,
        image_in_tokens BIGINT NOT NULL DEFAULT 0,
        image_out_tokens BIGINT NOT NULL DEFAULT 0,
        cost_usd NUMERIC(12,6) NOT NULL DEFAULT 0,
        duration_ms BIGINT NULL,
        is_test BOOLEAN NOT NULL DEFAULT FALSE,
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )");
    $db->exec("CREATE INDEX IF NOT EXISTS ix_ai_usage_month ON ai_usage(recorded_at, role)");

    // Permanent artwork identity. The row survives deletes (deleted_at) and regenerations.
    $db->exec("CREATE TABLE IF NOT EXISTS ai_artworks (
        id BIGSERIAL PRIMARY KEY,
        code VARCHAR(20) NOT NULL UNIQUE DEFAULT ('AWG-' || lpad(nextval('ai_artwork_seq')::text, 6, '0')),
        plan_id BIGINT NULL REFERENCES ai_plans(id) ON DELETE SET NULL,
        board_id BIGINT NULL REFERENCES ai_plan_boards(id) ON DELETE SET NULL,
        sunburst_job_id BIGINT NULL REFERENCES ai_jobs(id) ON DELETE SET NULL,
        flare_job_id BIGINT NULL REFERENCES ai_jobs(id) ON DELETE SET NULL,
        cell_index INTEGER NULL,
        name VARCHAR(200) NULL,
        stage VARCHAR(30) NOT NULL DEFAULT 'Sunburst Completed',
        flags JSONB NOT NULL DEFAULT '[]'::jsonb,
        qa_status VARCHAR(10) NOT NULL DEFAULT 'NYD' CHECK (qa_status IN ('Pass','Fail','NYD')),
        qa_checks JSONB NULL,
        qa_decided_by BIGINT NULL REFERENCES users(id) ON DELETE SET NULL,
        publish_status VARCHAR(20) NOT NULL DEFAULT 'Not Ready'
            CHECK (publish_status IN ('Not Ready','Ready to Publish','In Process','Published')),
        listing_title VARCHAR(300) NULL,
        tags JSONB NOT NULL DEFAULT '[]'::jsonb,
        published_at TIMESTAMPTZ NULL,
        is_test BOOLEAN NOT NULL DEFAULT FALSE,
        deleted_at TIMESTAMPTZ NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )");
    $db->exec("CREATE INDEX IF NOT EXISTS ix_ai_artworks_plan ON ai_artworks(plan_id, board_id, cell_index)");
    $db->exec("CREATE INDEX IF NOT EXISTS ix_ai_artworks_stage ON ai_artworks(stage) WHERE deleted_at IS NULL");

    // Every file ever produced. Rows are only added, never replaced: a new
    // version is a new row pointing at its parent.
    $db->exec("CREATE TABLE IF NOT EXISTS ai_files (
        id BIGSERIAL PRIMARY KEY,
        role VARCHAR(30) NOT NULL CHECK (role IN (
            'sunburst_collage','sunburst_crop','flare_reference','flare_collage',
            'flare_crop','upscaled','print_ready','thumbnail')),
        artwork_id BIGINT NULL REFERENCES ai_artworks(id) ON DELETE SET NULL,
        job_id BIGINT NULL REFERENCES ai_jobs(id) ON DELETE SET NULL,
        version INTEGER NOT NULL DEFAULT 1,
        parent_file_id BIGINT NULL REFERENCES ai_files(id) ON DELETE SET NULL,
        rel_path TEXT NOT NULL,
        sha256 CHAR(64) NOT NULL,
        width INTEGER NULL,
        height INTEGER NULL,
        bytes BIGINT NOT NULL,
        mime VARCHAR(60) NOT NULL DEFAULT 'image/png',
        is_test BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )");
    $db->exec("CREATE INDEX IF NOT EXISTS ix_ai_files_artwork ON ai_files(artwork_id, role, version)");
    $db->exec("CREATE INDEX IF NOT EXISTS ix_ai_files_job ON ai_files(job_id, role)");

    // Lineage: which Sunburst artwork a Flare artwork was rebuilt from, and where it sat.
    $db->exec("CREATE TABLE IF NOT EXISTS ai_artwork_links (
        id BIGSERIAL PRIMARY KEY,
        source_artwork_id BIGINT NOT NULL REFERENCES ai_artworks(id) ON DELETE CASCADE,
        flare_job_id BIGINT NOT NULL REFERENCES ai_jobs(id) ON DELETE CASCADE,
        group_position INTEGER NOT NULL,
        result_artwork_id BIGINT NULL REFERENCES ai_artworks(id) ON DELETE SET NULL,
        UNIQUE (flare_job_id, group_position)
    )");

    $db->exec("CREATE TABLE IF NOT EXISTS ai_audit_log (
        id BIGSERIAL PRIMARY KEY,
        at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        user_id BIGINT NULL,
        username VARCHAR(100) NULL,
        action VARCHAR(80) NOT NULL,
        entity VARCHAR(40) NULL,
        entity_id VARCHAR(40) NULL,
        detail JSONB NULL,
        ip VARCHAR(45) NULL
    )");
    $db->exec("CREATE INDEX IF NOT EXISTS ix_ai_audit_at ON ai_audit_log(at DESC)");

    // One OpenAI Batch = one input file = one model. Many jobs share a batch.
    // idempotency_key is sent to OpenAI as batch metadata so a batch whose
    // creation reply was lost can be found again instead of being created twice.
    $db->exec("CREATE TABLE IF NOT EXISTS ai_batches (
        id BIGSERIAL PRIMARY KEY,
        code VARCHAR(20) NOT NULL UNIQUE DEFAULT ('BAT-' || lpad(nextval('ai_batch_seq')::text, 6, '0')),
        idempotency_key VARCHAR(120) NOT NULL UNIQUE,
        kind VARCHAR(20) NOT NULL DEFAULT 'sunburst',
        model VARCHAR(120) NOT NULL,
        endpoint VARCHAR(60) NOT NULL,
        state VARCHAR(20) NOT NULL DEFAULT 'Preparing'
            CHECK (state IN ('Preparing','Submitting','Submitted','Completed','Failed','Manual Review')),
        submission_state VARCHAR(20) NOT NULL DEFAULT 'preparing'
            CHECK (submission_state IN ('preparing','submitting','uncertain','submitted')),
        openai_batch_id VARCHAR(80) NULL,
        openai_file_id VARCHAR(80) NULL,
        output_file_id VARCHAR(80) NULL,
        error_file_id VARCHAR(80) NULL,
        openai_status VARCHAR(30) NULL,
        input_rel_path TEXT NULL,
        request_count INTEGER NOT NULL DEFAULT 0,
        completed_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0,
        checks INTEGER NOT NULL DEFAULT 0,
        next_poll_at TIMESTAMPTZ NULL,
        submitted_at TIMESTAMPTZ NULL,
        completed_at TIMESTAMPTZ NULL,
        last_error TEXT NULL,
        is_test BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )");
    $db->exec("CREATE INDEX IF NOT EXISTS ix_ai_batches_state ON ai_batches(state, next_poll_at)");
    $db->exec("ALTER TABLE ai_jobs ADD COLUMN IF NOT EXISTS batch_id BIGINT NULL REFERENCES ai_batches(id) ON DELETE SET NULL");
    $db->exec("CREATE INDEX IF NOT EXISTS ix_ai_jobs_batch_id ON ai_jobs(batch_id)");

    // Columns added after the first release. ADD COLUMN IF NOT EXISTS keeps
    // servers that already created the tables in step with fresh installs.
    $db->exec("ALTER TABLE ai_plans ADD COLUMN IF NOT EXISTS meta JSONB NOT NULL DEFAULT '{}'::jsonb");
    $db->exec("ALTER TABLE ai_plans ADD COLUMN IF NOT EXISTS rejected_reason TEXT NULL");
    $db->exec("ALTER TABLE ai_artworks ADD COLUMN IF NOT EXISTS brief JSONB NOT NULL DEFAULT '{}'::jsonb");
    $db->exec("ALTER TABLE ai_usage ADD COLUMN IF NOT EXISTS tool_calls INTEGER NOT NULL DEFAULT 0");
    $db->exec("ALTER TABLE ai_usage ADD COLUMN IF NOT EXISTS text_cached_tokens BIGINT NOT NULL DEFAULT 0");
    $db->exec("ALTER TABLE ai_usage ADD COLUMN IF NOT EXISTS text_out_tokens BIGINT NOT NULL DEFAULT 0");
    // Crop geometry and checks for a cropped artwork (cell, content and crop boxes, flags, options used).
    $db->exec("ALTER TABLE ai_files ADD COLUMN IF NOT EXISTS meta JSONB NULL");
    // FALSE means a price was missing when this usage was recorded; cost_usd is then a lower bound.
    $db->exec("ALTER TABLE ai_usage ADD COLUMN IF NOT EXISTS priced BOOLEAN NOT NULL DEFAULT TRUE");

    collageSeedDefaults($db);
    $done = true;
}

// Defaults are inserted once and never overwrite what an operator changed.
function collageSeedDefaults(PDO $db): void {
    $defaults = [
        // Model ids come from here. Astra is empty on purpose: set it in Settings.
        'models' => [
            // Documented as the research model for web search (OpenAI web search guide).
            // Still just a setting: change it in Settings if your project uses another id.
            'astra' => 'gpt-6.3-astra',
            'sunburst' => 'gpt-image-2.6-sunburst',
            'sunburst_fallback' => 'gpt-image-2.5-sunburst',
            'flare' => 'gpt-image-2.6-flare',
            'flare_fallback' => 'gpt-image-2.5-flare',
        ],
        // Batch only. A model without Batch support is replaced by its fallback.
        'processing' => ['mode' => 'batch', 'allow_synchronous' => false],
        'sunburst' => ['quality' => 'medium', 'densities' => [4, 8, 12, 16, 24], 'default_density' => 16, 'output_format' => 'png'],
        // auto_queue: a cleanly cropped collage goes to Flare once by itself. Grids per group size
        // (1–8) default to collage-worker/worker/flare.py DEFAULT_GRIDS; add 'grids' here to override.
        'flare' => ['quality' => 'medium', 'group_size' => 8, 'individual_mode' => false, 'method' => 'edit', 'auto_queue' => true],
        // Output size per density. Geometry is cols x rows; size must be one the model supports.
        'grids' => [
            '4' => ['cols' => 2, 'rows' => 2, 'size' => '1024x1024'],
            '8' => ['cols' => 4, 'rows' => 2, 'size' => '1536x1024'],
            '12' => ['cols' => 4, 'rows' => 3, 'size' => '1536x1024'],
            '16' => ['cols' => 4, 'rows' => 4, 'size' => '1024x1024'],
            '24' => ['cols' => 6, 'rows' => 4, 'size' => '1536x1024'],
        ],
        // concurrency = batches in flight at once; batch_size = collages per batch.
        'queue' => ['concurrency' => 2, 'batch_size' => 20, 'max_attempts' => 5, 'backoff_base_seconds' => 60, 'backoff_max_seconds' => 3600, 'poll_seconds' => 60],
        'budget' => ['daily_usd' => 0, 'monthly_usd' => 0, 'per_job_usd' => 0, 'enforce' => true], // 0 = no limit
        'upscale' => ['enabled' => true, 'engine' => 'real-esrgan'],
        // Collage cropping (collage-worker/worker/cropping.py). Fractions are of one grid cell.
        'crop' => ['bg_tolerance' => 24, 'search_pct' => 0.12, 'padding_pct' => 0.04, 'min_fill' => 0.004, 'center_tolerance' => 0.25],
        // Astra research: how far back it looks, how many plans per run, reasoning effort.
        'astra' => ['reasoning_effort' => 'high', 'max_plans_per_run' => 10, 'dedupe_days' => 90, 'poll_seconds' => 15, 'timeout_minutes' => 30],
        // Manual image-output token estimates, keyed "model|quality|size". Used for cost
        // estimates only until real usage exists for that combination.
        'estimates' => ['image_out_tokens' => new stdClass()],
    ];
    $st = $db->prepare("INSERT INTO ai_settings (key, value) VALUES (?, CAST(? AS jsonb)) ON CONFLICT (key) DO NOTHING");
    foreach ($defaults as $k => $v) $st->execute([$k, json_encode($v)]);
    // Earlier releases seeded an empty Astra id; fill it only if it was never set.
    $db->exec("UPDATE ai_settings SET value = jsonb_set(value, '{astra}', '\"gpt-6.3-astra\"')
               WHERE key = 'models' AND COALESCE(value->>'astra', '') = ''");

    // Capabilities as stated by the official docs (checked 21 Dec 2026). source='docs'
    // marks them as unverified against this project until Verify models runs.
    $caps = [
        ['gpt-image-2.5-sunburst', 'sunburst', true,  'Batch listed in the Batch guide'],
        ['gpt-image-2.6-sunburst', 'sunburst', false, 'Model page lists Batch as not supported'],
        ['gpt-image-2.5-flare',    'flare',    true,  'Batch listed in the Batch guide'],
        ['gpt-image-2.6-flare',    'flare',    false, 'Model page lists Batch as not supported'],
    ];
    $st = $db->prepare("INSERT INTO ai_model_capabilities (model, role, supports_batch, supports_edits, note)
        VALUES (?, ?, ?, TRUE, ?) ON CONFLICT (model) DO NOTHING");
    foreach ($caps as [$m, $r, $b, $n]) $st->execute([$m, $r, $b ? 'true' : 'false', $n]);

    // Prices: left empty. Costs show as "price not set" until an admin enters them
    // from the OpenAI pricing page (list prices change; they are not hardcoded here).
}
