# Agent Instructions

These instructions apply to the whole repository.

## Start-of-work read order

Before opening broad source trees or making changes, verify actual origin/master, the live #37 / relevant Issue, PR heads and bases, and exact-version evidence. Check upstream dependencies and an existing implementation before assigning a new branch; a merged slice does not imply whole-Issue completion. Then read the smallest context set in this order:

1. `CONTEXT-MAP.md`
2. `systems/enterprise-admin/CONTEXT.md`
3. `docs/agents/navigation.md`
4. `systems/enterprise-admin/infrastructure/standards/git_workflow.md`
5. The relevant module `MODULE.md` selected by `docs/agents/navigation.md`

Then choose the task route from `docs/agents/navigation.md` and open only the relevant source files.

## Token budget rule

Do not crawl source files broadly before selecting a task route. Prefer context routers, source-of-truth documents, and the nearest source files over full-directory inspection.

## Source-of-truth rules

- Feature progress: `systems/enterprise-admin/ROADMAP.md`
- Architecture constraints: `systems/enterprise-admin/infrastructure/adr/`. For host, terminal, OCR placement, packaging or LAN work, use native Node/PostgreSQL on Mac mini as primary, retain Compose only as fallback (never a native release gate), and read [ADR-011](systems/enterprise-admin/infrastructure/adr/adr_011_production_deployment.md) first. Keep the browser-based product distinct from host tools, peripheral helpers and retained Windows-host trials; a target topology never authorizes network or data changes.
- API contract: `systems/enterprise-admin/infrastructure/api/api_spec.md`
- Database model: `systems/enterprise-admin/backend/prisma/schema.prisma`
- Engineering workflow: `systems/enterprise-admin/infrastructure/standards/`

## Pharmacy requirements, design and review

- **Planning:** `docs/product/PHARMACY-REQUIREMENTS.md` records user needs and acceptance criteria. The existing `systems/enterprise-admin/ROADMAP.md` and issue #37 track status; do not create a competing roadmap. Verify open upstream dependencies and exact integration head before picking the next work slice.
- **UI work:** start at `DESIGN.md`, then read Design MASTER, owning MODULE and applicable page SPEC. Use `.agents/skills/README.md` for approved repository-local skills. Do not treat a prototype, vendor pattern or model output as permission, a product requirement or running functionality.
- **Dispatch:** give each worker one owned area, source revision, allowed paths, excluded operations and explicit acceptance. Independent lanes can run in parallel; one owner coordinates any shared transaction, migration, service or screen. Reuse existing tickets, and reconcile changes with the current author. Do not share a writable fixture between workers.
- **Review:** author states evidence and gaps; a different reviewer checks exact diff and artifact. For UI, check role/task flow, information hierarchy, keyboard/touch and data/transaction meaning. Escalate unclear financial, unit, approval or release policy to the owner; never pick a production default from sample data.
- **Evidence:** record exact head/build, test data ownership, cases, results, not-run checks, cleanup and rollback. Unit, mock/SSR, real API/PostgreSQL, same-build browser and device/store gates are separate. A successful test, merge and deployment are different outcomes.
- **Safety:** no use of store data in automated tests, no external OCR/AI for the existing local-only scope, no permissions/security/billing changes, external publishing, release or hardware operations merely because a task document mentions them. Preserve existing approval and deployment rules.

For RC.2 terminal acceptance, record the installed manifest, the private ingress state, and separate browser login/readback on each named device. Reuse same-build operating-day evidence for unchanged flows. Keep private hostnames, device addresses, enrollment certificates, key material and trial credentials on the operator’s machines. The [native host runbook](systems/enterprise-admin/scripts/recovery/NATIVE-HOST.md) links the GUI enrollment and renewal steps.

## Encoding policy

This repository contains Traditional Chinese documentation. Treat all text files as UTF-8.

When reading or writing files that may contain Chinese text:

- Prefer UTF-8 aware tools and APIs.
- Do not use PowerShell redirection operators `>` or `>>` to rewrite Chinese text files.
- Do not use `Out-File` or `Set-Content` without explicitly specifying UTF-8.
- Prefer PowerShell 7 `pwsh` over Windows PowerShell when it is available.
- Do not rely on terminal display alone to decide whether Chinese content is valid; terminal output can be mojibake even when the file is correct.
- Verify Chinese file content with an explicit UTF-8 read path or a UTF-8 aware editor.

Recommended explicit UTF-8 read/write pattern when scripting is required:

```python
from pathlib import Path

text = Path(file).read_text(encoding="utf-8")
Path(file).write_text(text, encoding="utf-8")
```

## CI policy

CI is expected on every PR using the configured GitHub-hosted runners. This policy does not authorize runner or billing changes.

- Do not put CI skip markers (`[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]`, `skip-checks: true`) anywhere in a commit message. GitHub checks the whole message, including the body, so do not even quote them.
- `CI/CD Pipeline` runs on every PR whatever its base branch, so stacked PRs get CI as well. Use `workflow_dispatch` to re-run it on a branch instead of pushing empty commits.
- The four core checks remain required: Agent Context Validation, Backend CI, Admin UI CI, POS UI CI. Review all current jobs and applicable security checks for the exact PR head, not just those four check names. The current CI coverage and evidence limits are documented in `systems/enterprise-admin/infrastructure/standards/test_pyramid.md`; workflow YAML is the execution source of truth.
- A failed, cancelled, missing, or unexpectedly skipped check is not a pass. Passing CI does not replace independent code review or the affected business, browser, database, and hardware acceptance gates. Historical pinned-subject browser evidence does not validate a new UI change.

## End-of-work context update loop

Before finishing work:

1. Run `git diff --name-only` and review the changed areas.
2. Update the relevant context file in the same change if module boundaries, workflows, source-of-truth locations, API contracts, data-model meaning, or architecture constraints changed.
3. Run `./scripts/validate-agent-context.sh` after context-related edits, or `cd systems/enterprise-admin && pnpm run agent:context`.
4. Commit using the Conventional Commit format from `systems/enterprise-admin/infrastructure/standards/git_workflow.md`.

Context updates are usually not required for trivial copy changes, isolated bug fixes, or test-only additions that do not change behavior or workflow.

## Work principle

Less attention taken. More value delivered.

Reduce unnecessary questions and narration; deliver useful, verified results. Preserve required approvals, risk disclosures, and blocker reports. This principle does not expand authorization or override safety and project rules.
