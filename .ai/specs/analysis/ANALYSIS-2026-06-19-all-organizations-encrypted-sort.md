# Pre-Implementation Analysis: All-Organizations Encrypted Column Sort

> Spec: `.ai/specs/2026-06-19-all-organizations-encrypted-sort.md`
> Issue: [#3342](https://github.com/open-mercato/open-mercato/issues/3342)
> Date: 2026-06-19

## Executive Summary

The fix is small, well-isolated, and **backward-compatible** — purely additive to internal (undocumented)
surfaces: one optional method on the `TenantDataEncryptionService` interface (BC §9 explicitly allows this), one
optional trailing parameter on `resolveEncryptedSortFields` (only 2 internal callers), and pass-through wiring in
both query engines. No DB migration, no API/event/ACL/route change. **Recommendation: ready to implement after
three minor spec additions** (Risks section, caching decision, pinned SQL semantics). Risk profile: `risk-medium`
driven only by "shared infra blast radius", not by contract breakage.

## Backward Compatibility

### Audit against all 14 contract surfaces

| # | Surface | Touched? | Classification |
|---|---------|----------|----------------|
| 1 | Auto-discovery file conventions | No | — |
| 2 | Type definitions & interfaces | Yes — optional member on structural `QueryEncryptionService` / inline `EncryptionResolver` | ✓ ADDITIVE (optional field; not a documented public type) |
| 3 | Function signatures | Yes — optional trailing `organizationIds?` on `resolveEncryptedSortFields` | ✓ ADDITIVE (optional param; not in BC §3 table; 2 internal callers) |
| 4 | Import paths | No | — |
| 5 | Event IDs | No | — |
| 6 | Widget spot IDs | No | — |
| 7 | API route URLs | No — response ordering changes, no schema/field change | ✓ Behavior fix only |
| 8 | Database schema | No (D1: no seeding change, no migration) | — |
| 9 | DI service names | Yes — new optional method on the service resolved as `tenantEncryptionService` | ✓ ADDITIVE (BC §9: "MAY add optional methods to existing service interfaces") |
| 10 | ACL feature IDs | No | — |
| 11 | Notification type IDs | No | — |
| 12 | AI agent/tool IDs | No | — |
| 13 | CLI commands | No | — |
| 14 | Generated file contracts | No | — |

### Violations Found

None. No frozen/stable contract surface is renamed, removed, or narrowed.

Codebase facts confirming additivity:
- `resolveEncryptedSortFields` callers: exactly `packages/shared/src/lib/query/engine.ts:529` and
  `packages/core/src/modules/query_index/lib/engine.ts:542`. No external/module callers.
- `getEncryptedFieldNames` / `QueryEncryptionService` / `resolveEncryptedSortFields` are **absent** from
  `BACKWARD_COMPATIBILITY.md` and both package `AGENTS.md` files — not documented public contracts.
- Engines resolve the concrete service via DI key `tenantEncryptionService`
  (`packages/core/src/modules/query_index/di.ts:25,50`; `packages/shared/src/lib/di/container.ts:155`) →
  `TenantDataEncryptionService` (`packages/core/src/bootstrap.ts:183`).

### Missing BC Section

Minor: the spec has a **"Backward Compatibility"** section (additive analysis present) but the BC protocol step 5
nominally asks for a section titled **"Migration & Backward Compatibility"** explicitly stating "no migration
required". Low severity — recommend renaming/adding the one-liner.

## Spec Completeness

### Missing Sections

| Section | Impact | Recommendation |
|---------|--------|----------------|
| Risks & Impact Review | No single place enumerating failure modes / severities; reviewer must infer | Add a short Risks section (perf, caching, symmetric-engine, NULL/global SQL correctness) |
| Final Compliance Report | Spec-writing checklist result not recorded | Add a 3-line compliance note (encryption canonical, no DS/UI surface, additive BC) |
| Changelog | `.ai/specs/AGENTS.md` convention | Add a one-line changelog entry on finalize |

### Incomplete Sections

| Section | Gap | Recommendation |
|---------|-----|----------------|
| Design §1 (service method) | SQL semantics not pinned: NULL/global row inclusion, `IN(...)` param binding, `tenantId = null` behavior | Pin: mirror `getMap` candidate semantics as a UNION; build `IN` with placeholders (no array binding); when `tenantId` null → global-only |
| Design §1 | Caching unspecified — new method bypasses `getMap` memo/miss cache; all-orgs encrypted-sort pays a query per request | Decide v1 = no cache (accept per-request query, gated to encrypted-sort in multi/all-org scope); note caching as follow-up |
| Test Coverage | Doesn't state the engine-level mock shape for the regression test | Specify: mock `getEncryptedFieldNames(org=null) → []` AND `getEncryptedFieldNamesForScope(...) → ['display_name']`; assert in-memory order + no SQL `ORDER BY` |

## AGENTS.md Compliance

### Violations

None. Observations to honor during implementation:

| Rule | Source | Note |
|------|--------|------|
| No `any` on exported shared interfaces | `packages/shared/AGENTS.md` | Type the new method precisely (`EntityId`, `readonly string[] \| null`, `Promise<readonly string[]>`) |
| shared must not import core | `packages/shared/AGENTS.md` | New method lives in shared encryption service; rejects the default-maps fallback (which would couple to core) — already excluded by design |
| No hand-rolled AES / use `TenantDataEncryptionService` | `packages/core/AGENTS.md` → Encryption | Fix stays inside the service; compliant |
| Integration tests self-contained (fixtures in setup, cleanup in teardown, no seeded-data reliance) | `.ai/qa/AGENTS.md` | Spec Phase 3 already states this; enforce ≥2 orgs + encryption enabled |
| Canonical mechanisms | spec-writing heuristic | Reuses existing query engine + plaintext-sort path; no DIY substitute |

## Risk Assessment

### High Risks
None.

### Medium Risks

| Risk | Impact | Mitigation |
|------|--------|------------|
| In-memory sort over large all-orgs result set | Encrypted-column sort loads all matching rows before pagination; bigger in all-orgs | Accepted (D3) — same mechanism as today's single-org path; file bounded-result follow-up |
| Union-query correctness vs `getMap` semantics | Under-detection → bug persists; over-detection → only a perf cost (safe) | Mirror `getMap` candidate rows (org-in-scope OR tenant-level NULL OR global); cover with unit test |
| Asymmetric engine fix | Fixing `BasicQueryEngine` but missing `HybridQueryEngine` (or vice-versa) leaves the active path broken | Edit both call sites in the same change; add a test in each engine's suite |

### Low Risks

| Risk | Impact | Mitigation |
|------|--------|------------|
| New per-request query (no cache) for encrypted-sort in all-orgs | Minor latency on those specific list requests | Acceptable v1; caching is an isolated follow-up |
| Test-harness mock drift | Existing engine tests mock the service structurally | Add `getEncryptedFieldNamesForScope` to new-test mocks only; optional member keeps old mocks compiling |

## Gap Analysis

### Critical Gaps (Block Implementation)
None.

### Important Gaps (Should Address — fold into spec before coding)
- **SQL semantics** for `getEncryptedFieldNamesForScope`: NULL/global inclusion, parameterized `IN`, `tenantId`
  null handling.
- **Caching decision**: v1 = no cache; note follow-up.
- **Risks & Impact** section in the spec.

### Nice-to-Have Gaps
- Changelog + Final Compliance note.
- Explicit mention that `people`/`deals` (and any encrypted-sort list) inherit the fix — broaden the integration
  assertion or add a note.

## Remediation Plan

### Before Implementation (Must Do)
1. Add a **Risks & Impact Review** section to the spec (copy the Medium/Low rows above).
2. Pin **SQL + caching** details in Design §1 (UNION mirroring `getMap`; placeholder `IN`; `tenantId=null` →
   global; v1 no cache + follow-up note).
3. Rename the spec's BC section to **"Migration & Backward Compatibility"** with an explicit "no migration" line.

### During Implementation (Add to Spec / honor)
1. Type the new method/param precisely — no `any` (shared rule).
2. Edit **both** engine call sites symmetrically; add a regression test in **both** `engine.test.ts` and
   `hybrid-engine.test.ts` plus a `tenantDataEncryptionService.test.ts` unit test for the union.
3. Self-contained integration test: companies list, encrypted `display_name`, all-orgs scope, ASC + DESC.

### Post-Implementation (Follow Up)
1. D3 bounded-result/memory guardrail for encrypted-column sorts (separate spec/issue).
2. Optional caching for `getEncryptedFieldNamesForScope` (tenant-scoped, invalidated with encryption maps).

## Recommendation

**Ready to implement after the three "Before Implementation" spec additions.** They are documentation-only
(Risks section, SQL/caching pinning, BC-section rename) and do not change the agreed design. BC risk is nil;
implementation risk is contained to shared query/encryption infra and fully covered by unit + integration tests.
