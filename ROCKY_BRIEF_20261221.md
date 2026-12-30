# Dispatch Brief for Rocky: Mycelial Brain Post-Base Architecture & Code Upgrade

Dispatch ref: MB-POSTBASE-7C4E
Project: Forest_OS (target repo: `/home/george/Myceliate_Master/UNDERSTORY/mycelial-brain-mcp`)
Model: `gemini-4-neon-high`

## 1. Context & Boundaries (READ FIRST)

Base (Base44 Superagent, formerly Bodhi) was retired (`2026-12-17`) and deleted (`2026-12-21`) with no live connection to the Mycelial Brain MCP. George wants the Brain maintained cleanly with Zeus (governance/canon), Opsin (backups/health/cron), and Rocky (`server.js` engineering).

**Live verified state (2026-12-21):**
- Cloud Run server `mycelial-brain` v3.4.0 is live, Bearer-auth enforced (`HTTP 401` unauth), `2,335` cached docs.
- Verified full backup exists locally at `~/.hermes/backups/brain_backup_2026-12-22_full.json` (`13.88 MB`, SHA-256 `32d5c49912cc061641ae735e9ee53a2b57b7aecd9d07cde1b39783f2adab00f5`, `2,318` non-empty, `14` empty, `3` 404 ghosts) and on Drive `googledrive:Myceliate/Brain_Files/snapshots/`.
- Prefix counts: `doc-` `1,544` (`doc-forest-` `531`, `doc-arboretum-` `344`), `bodhi/` `401`, `hermes/` `154`, `antigravity/` `20`, `vault/` `13`, `base/` `0`, `archive/` `0`.
- Supersession defect: `brain_search("arboracle retired openarbor")` ranks `2026-12-06` (`9.5`) alongside three `2026-10-03` drafts tied at `8`.
- 404 ghost index entries: `george-projects-outcomes`, `george-skills-capabilities`, `why-hire-george`.

**Hard safety rules (DO NOT VIOLATE):**
- **NO** Cloud Run deploy, **NO** live GCS write or deletion, **NO** live Brain MCP mutations (`brain_write` / delete).
- **NO** `git commit` or `git push`. Leave Hermes in charge of git.
- **NO** reading or sending family/medical/client PII (`PEOPLE-` files, raw chat exports, `.env`).
- **ONLY** edit inside `/home/george/Myceliate_Master/UNDERSTORY/mycelial-brain-mcp/`. Do not touch `~/AGENTS.md`, `~/.hermes/**`, or sibling repos.

## 2. Engineering Deliverables (Local Code + Tests Only)

1. **Namespace upgrade & Bodhi migration plan (`server.js`):**
   - Add `'archive/'` and `'opsin/'` to `allowedNs` (keep `'bodhi/'` readable for backward compatibility during transition, never break existing paths).
   - Add bidirectional read-alias helper option so once `bodhi/<slug>` is migrated to `archive/bodhi/<slug>` (George decides final target prefix: `archive/bodhi/` vs `legacy-base/`), legacy reads for `bodhi/<slug>` still resolve cleanly until deprecated.
   - Write a **dry-run-by-default** migration script `scripts/migrate_namespace.py` supporting `--from bodhi/ --to archive/bodhi/` with `--dry-run` (default), `--execute` (requires explicit flag), manifest output, SHA-256 read-back verification, and zero deletes unless `--verify-and-delete` is explicitly passed after full hash match. Do NOT run `--execute`.
2. **Explicit supersession ranking (`server.js`):**
   - Support optional metadata fields `status` (`active` | `superseded` | `archived` | `deprecated`) and `superseded_by` (path string) in document frontmatter/JSON.
   - In `brain_search`, demote `superseded`/`archived`/`deprecated` docs (e.g., `0.35x` multiplier or explicit penalty) while preserving visibility and returning `status` and `superseded_by` fields in search results so callers can follow the chain.
3. **Sequential `doc-N` collision safety (`server.js`):**
   - Audit `_sequence.counter` write path in `server.js` and add GCS generation precondition (`ifGenerationMatch`) or documented atomic retry loop so concurrent sequential writes cannot silently overwrite or double-allocate `doc-N`.
4. **Tests & verification:**
   - Add a local unit test script `tests/test_postbase_upgrades.mjs` (or `.py` matching repo style) exercising:
     - `allowedNs` accepts `hermes/`, `opsin/`, `archive/`, `antigravity/`, rejects unknown prefixes
     - read-alias resolution for `bodhi/` -> `archive/bodhi/`
     - supersession demotion puts active `2026-12-06` cleanly ahead of superseded `2026-10-03` drafts
     - migration script dry-run mode makes zero network writes
   - Run `node --check server.js` and your test suite, capture exact exit codes and summary lines.
5. **Summary report (`POSTBASE_UPGRADE_REPORT.md` inside repo root):**
   - Exact files changed, test output (real stdout + exit code), exact Cloud Run deploy command handed back for George's approval (service, project, region, rollback note), and recommended namespace decision (`archive/bodhi/` vs `legacy-base/`).
