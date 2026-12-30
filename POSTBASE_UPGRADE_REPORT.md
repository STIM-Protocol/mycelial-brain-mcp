# Mycelial Brain Post-Base Upgrade Report

Dispatch ref: `MB-POSTBASE-7C4E`
Date: `2026-12-21`
Repository: `/home/george/Myceliate_Master/UNDERSTORY/mycelial-brain-mcp`
Target server version: `3.5.0` (upgraded from `3.4.0`)

## 1. Safety Boundary Confirmation

- No Cloud Run deployment was executed.
- No live GCS writes, reads, or deletions were executed.
- No live Brain MCP mutations (`brain_write` or delete) were executed.
- No `git commit` or `git push` was executed.
- No `PEOPLE-`, family/medical/client PII, raw chat exports, or `.env` files were read.
- All file edits remained strictly inside `/home/george/Myceliate_Master/UNDERSTORY/mycelial-brain-mcp/`.

## 2. Exact Files Changed and Created

| File | Action | Summary |
|------|--------|---------|
| `server.js` | Modified (`+470/-130`) | Added `archive/` and `opsin/` to `ALLOWED_NAMESPACES` while retaining `bodhi/`; added bidirectional read-alias resolver (`bodhi/` and configurable `BODHI_ARCHIVE_PREFIX`, defaulting to `archive/bodhi/`); added explicit `status` (`active`, `superseded`, `archived`, `deprecated`) and `superseded_by` support in frontmatter, JSON payloads, `_index.json`, `writeDoc`, and `brain_write`; added `0.35x` supersession demotion in `searchDocs` while preserving visibility and returning `status` and `superseded_by`; hardened `_sequence.counter` allocation with metadata-first generation-pinned reads, `ifGenerationMatch` CAS, in-process serialization queue, and fail-closed `SequenceAllocationError` (`-32005`) replacing the previous unguarded fallback write; guarded `app.listen` with `require.main === module` and exported testable helpers. |
| `package.json` | Modified (`+1/-1`) | Bumped version from `3.4.0` to `3.5.0` to match `SERVER_VERSION` in `server.js`. |
| `scripts/migrate_namespace.py` | Created | Dry-run-by-default namespace migration utility supporting `--from bodhi/ --to archive/bodhi/`, offline `--source-json` dry-run planning, JSON manifest output, `--execute` live GCS copy with `if_generation_match=0` clobber protection and mandatory SHA-256 read-back verification of both payload and document `content`, and gated `--verify-and-delete` that requires `--execute` plus 100% SHA-256 verification match before issuing generation-guarded source deletes. |
| `tests/test_postbase_upgrades.mjs` | Created | Offline unit test suite (`node:test`) with an in-memory GCS generation mock covering namespace allowlist validation, bidirectional read-alias resolution, supersession ranking (`2026-12-06` active vs `2026-10-03` superseded drafts), concurrent `doc-N` CAS allocation and fail-closed exhaustion, `migrate_namespace.py` dry-run zero-write guarantees and hash-mismatch delete blocking, and `writeDoc` metadata persistence. |
| `POSTBASE_UPGRADE_REPORT.md` | Created | This report. |

Note on `Dockerfile`: `Dockerfile` copies `package*.json` and `server.js` only. `scripts/` and `tests/` are excluded from the runtime container image without modifying `Dockerfile`.

## 3. Sequence Allocation Audit Findings (`server.js`)

Audit of `_sequence.counter` in `server.js` v3.4.0 identified three concurrency defects, all fixed in v3.5.0:

1. **Unguarded fallback clobber:** After retry exhaustion, v3.4.0 fell back to `getMaxDocNum() + 1` and called `resFile.save(...)` without `preconditionOpts: { ifGenerationMatch: 0 }` while swallowing errors with `.catch(() => {})`, risking silent overwrite or double-allocation of `doc-N`. Fixed by removing the unguarded fallback and failing closed with `SequenceAllocationError` (`code: -32005`).
2. **Metadata/download TOCTOU window:** v3.4.0 called `counterFile.download()` before `counterFile.getMetadata()`. Under concurrent updates, stale counter bytes could pair with a newer generation and pass `ifGenerationMatch`. Fixed by fetching `getMetadata()` first and reading the pinned generation via `bucket.file(COUNTER_FILE, { generation: expectedGen }).download()`.
3. **Intra-instance 412 storms:** Added an in-process serialization queue (`allocationQueue`) so concurrent allocations inside one container serialize cleanly while GCS `ifGenerationMatch` CAS guarantees safety across containers.
4. **Observed drift scan ceiling:** v3.4.0 capped `getMaxDocNum()` and `brain_verify()` scans at `num < 900`. Preserved as `SEQ_DRIFT_SCAN_CEILING` (env-configurable, default `900`) to avoid jumping the counter if outlier test IDs exist above `900`. Raise `SEQ_DRIFT_SCAN_CEILING` once sequential IDs approach `900`.

## 4. Verification Output (Real Stdout and Exit Codes)

### Command 1: `node --check server.js`

- Exit code: `0`
- Stdout: (empty, valid syntax)

### Command 2: `python3 -m py_compile scripts/migrate_namespace.py`

- Exit code: `0`
- Stdout: (empty, valid syntax)

### Command 3: `node --test tests/test_postbase_upgrades.mjs`

- Exit code: `0`
- Stdout:

```text
Reservation collision for doc-425, retrying sequence allocation
✔ 1. allowedNs accepts hermes/, opsin/, archive/, antigravity/, bodhi/ and rejects unknown prefixes (1.279896ms)
✔ 2. bidirectional read-alias resolves bodhi/ <-> archive/bodhi/ and supports custom target prefix (2.518499ms)
✔ 3. supersession demotion ranks active 2026-12-06 cleanly ahead of superseded 2026-10-03 drafts while preserving visibility (1.320246ms)
✔ 4. sequential doc-N allocation uses GCS ifGenerationMatch CAS, survives races, never overwrites, and fails closed (10.132011ms)
✔ 5. migrate_namespace.py dry-run mode defaults safely and makes zero network writes or deletes (199.048269ms)
✔ 6. writeDoc persists status and superseded_by metadata, rejects invalid status, and updates search ranking (1.246699ms)
ℹ tests 6
ℹ suites 0
ℹ pass 6
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 461.303741
```

## 5. Cloud Run Deploy Command for George's Approval

### Conflicting Service Name Notice

Two repo sources name the Cloud Run service differently:
- `ROCKY_BRIEF_20261221.md` states the live Cloud Run service is `mycelial-brain` (`v3.4.0`).
- `package.json` (`scripts.deploy`) lists `mycelial-brain-mcp` (`--region us-central1 --project arboracle`).

Confirm the live service name and capture the current ready revision before deploying:

```bash
gcloud run services list --project arboracle --region us-central1
gcloud run services describe <SERVICE_NAME> --project arboracle --region us-central1 --format='value(status.latestReadyRevisionName)'
```

### Approved Deploy Command (Run Only After George Confirms Service Name and Env)

- Project: `arboracle`
- Region: `us-central1`
- Service: `<SERVICE_NAME>` (`mycelial-brain` per brief, or `mycelial-brain-mcp` per `package.json`)
- Billing boundary: existing `arboracle` GCP project, stateless Cloud Run service, no new GCP products or buckets created.
- Preserves existing runtime env vars (`GCS_BUCKET_NAME`, `MCP_AUTH_TOKEN`); optionally set `--update-env-vars BODHI_ARCHIVE_PREFIX=archive/bodhi/` if overriding the default.

```bash
cd /home/george/Myceliate_Master/UNDERSTORY/mycelial-brain-mcp
gcloud run deploy <SERVICE_NAME> \
  --source . \
  --region us-central1 \
  --project arboracle
```

### Post-Deploy Smoke Check

```bash
curl -fsS https://<SERVICE_URL>/health
```

Confirm returned `server.version` is `3.5.0` and unauthenticated `POST /mcp` still returns `HTTP 401`.

### Rollback Plan

If v3.5.0 exhibits any defect after deploy, shift 100% of traffic back to the previously captured v3.4.0 revision (`<PREVIOUS_REVISION>`):

```bash
gcloud run services update-traffic <SERVICE_NAME> \
  --to-revisions <PREVIOUS_REVISION>=100 \
  --region us-central1 \
  --project arboracle
```

Because `server.js` v3.5.0 keeps `bodhi/` readable and uses additive metadata fields (`status`, `superseded_by`) in JSON and `_index.json`, rolling back to v3.4.0 does not corrupt existing objects.

## 6. Recommended Namespace Decision (`archive/bodhi/` vs `legacy-base/`)

Recommendation: **`archive/bodhi/`**

Reasons:
1. **Single archival root:** `archive/` is now an allowed top-level namespace in `ALLOWED_NAMESPACES`. Placing retired Bodhi records under `archive/bodhi/` avoids creating one-off top-level legacy prefixes for each retired agent (`archive/<agent>/` scales cleanly).
2. **Accurate provenance:** Per `ROCKY_BRIEF_20261221.md`, `bodhi/` holds `401` entries while `base/` holds `0`. `archive/bodhi/` preserves the actual historical namespace written by those entries.
3. **Automatic search demotion:** `server.js` v3.5.0 defaults any document under `archive/` without an explicit `status` field to `status: "archived"`, demoting historical records (`0.35x`) in `brain_search` while keeping them searchable and readable via bidirectional `bodhi/` aliases.
4. **Reversibility:** If George prefers `legacy-base/`, `server.js` supports setting `BODHI_ARCHIVE_PREFIX=legacy-base/` (plus adding `'legacy-base/'` to `ALLOWED_NAMESPACES`), and `scripts/migrate_namespace.py` accepts `--to legacy-base/` with no script changes.

### Suggested Migration Sequence (After Deploy and George's Approval)

1. Dry-run plan against local backup (zero network calls):
   ```bash
   python3 scripts/migrate_namespace.py \
     --from bodhi/ \
     --to archive/bodhi/ \
     --source-json ~/.hermes/backups/brain_backup_2026-12-22_full.json \
     --manifest /tmp/bodhi_migration_dryrun_manifest.json
   ```
2. Live copy and SHA-256 read-back verification (zero deletes):
   ```bash
   python3 scripts/migrate_namespace.py \
     --from bodhi/ \
     --to archive/bodhi/ \
     --bucket mycelial-brain-storage \
     --execute \
     --manifest /tmp/bodhi_migration_execute_manifest.json
   ```
3. Optional source cleanup only after inspecting manifest (`failed == 0`, `verified == total_matched`) and verifying live `brain_read("bodhi/<sample>")` resolves through the v3.5.0 read-alias:
   ```bash
   python3 scripts/migrate_namespace.py \
     --from bodhi/ \
     --to archive/bodhi/ \
     --bucket mycelial-brain-storage \
     --execute \
     --verify-and-delete \
     --overwrite-target \
     --manifest /tmp/bodhi_migration_delete_manifest.json
   ```
