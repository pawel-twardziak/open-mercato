# All-Organizations Encrypted Column Sort

> Status: READY FOR IMPLEMENTATION
> Issue: [#3342](https://github.com/open-mercato/open-mercato/issues/3342) — `bug: "All organizations" scope ignores encrypted column sort`
> Scope: OSS — `@open-mercato/shared` (query engine + encryption service) and `@open-mercato/core` (hybrid query engine)
> Labels: `bug`, `priority-high`, `risk-medium`, `needs-qa`

## TLDR

Sorting a CRUD list by an **encrypted** column (customers `display_name`) is correct in single-organization
scope but silently falls back to insertion order in **"All organizations"** scope. The query engines decide
whether a sort needs the in-memory "plaintext sort" path by asking the encryption service which fields are
encrypted **for one resolved `organizationId`**. In all-orgs scope that id is `null`, encryption maps are stored
per-organization, and the service's `null → tenant → global` fallback never matches the per-org map. The field is
therefore treated as plaintext and sorted by ciphertext via SQL `ORDER BY`, producing insertion-order rows.

Fix (detection-only): resolve encrypted sort fields against the **organization scope** (the orgs in play, or the
whole tenant when scope is unrestricted) instead of a single id, via a new additive encryption-service method.
The plaintext-sort path then engages whenever the field is encrypted for any org in scope. No data migration, no
change to per-row decryption, no change to how maps are seeded.

## Problem Statement

Confirmed root cause (code-verified):

1. Both engines compute a single `fallbackOrgId` and feed it to `resolveEncryptedSortFields`:
   - `packages/shared/src/lib/query/engine.ts:516-536`
   - `packages/core/src/modules/query_index/lib/engine.ts:528-548`
   ```ts
   const fallbackOrgId =
     opts.organizationId
     ?? (Array.isArray(opts.organizationIds) && opts.organizationIds.length === 1 ? opts.organizationIds[0] : null)
   const encryptedSortFields = await resolveEncryptedSortFields(
     encryptionService, entity, sortFields, opts.tenantId ?? null, fallbackOrgId,
   )
   const requiresPlaintextSort = encryptedSortFields.size > 0
   ```
2. In **all-orgs** scope the CRUD factory passes `organizationId = undefined`, `organizationIds = null`, while
   `tenantId` stays set:
   - `packages/shared/src/lib/crud/factory.ts:1299` (`scopedTenantId` always resolved), `1671-1675` (query opts)
   - `packages/core/src/modules/directory/utils/organizationScope.ts` — all-orgs → `selectedId = null`,
     `filterIds = null`, `tenantId` set.
   So `fallbackOrgId = null`.
3. Encryption maps are written **per organization** at setup:
   - `packages/core/src/modules/auth/lib/setup-app.ts:286` → `organizationId: organization.id` (not `null`).
4. `getEncryptedFieldNames(entity, tenantId, null)` → `getMap` only falls back
   `{org} → {tenant, org:null} → {tenant:null, org:null}`
   (`packages/shared/src/lib/encryption/tenantDataEncryptionService.ts:221-225,282-293`). A `null` org never
   matches the per-org rows, so it returns `[]`.
5. ⇒ `requiresPlaintextSort = false` ⇒ engine emits SQL `ORDER BY` over ciphertext
   (`engine.ts:835`) ⇒ insertion-order results.

Notes:
- Per-row **decryption still works** in all-orgs (each row decrypted with its own `organization_id`,
  `engine.ts:909`), so values render correctly — only ordering is wrong, exactly as reported.
- **Non-encrypted columns are unaffected** (plain SQL sort over plaintext).
- Affects **both** `BasicQueryEngine` and `HybridQueryEngine` (identical logic, shared helper).
- Pre-existing: the plaintext-sort path was added for single-org and the all-orgs scope was never covered.

## Cross-validation & alternatives considered

Three independent investigations converged on the **same** root cause (per-org encryption maps + `fallbackOrgId
= null` in all-orgs scope → field not recognized as encrypted → SQL `ORDER BY` over ciphertext). High confidence.

Alternatives weighed and **rejected**:

- **Iterate `organizationIds` and union (per-org `getEncryptedFieldNames` calls).** Fixes the multi-org case with
  a concrete list, but **does not fix the reported scenario**: an admin/superadmin with access to all of the
  tenant's orgs gets `organizationIds = null` (unrestricted), so there is no list to iterate and detection falls
  back to `getEncryptedFieldNames(tenant, null) → []`. Proponents of this approach paired it with a seeding
  change (below) to cover that gap — which D1 rejects. Our tenant-wide union (D2) covers the unrestricted case
  directly, so the seeding change is unnecessary.
- **Seed tenant-level maps (`organization_id = null`) + migrate existing tenants.** Rejected by D1 — touches
  existing tenant data and the per-org encryption model for a read-path bug.
- **Fall back to module `defaultEncryptionMaps` when no DB map matches.** Rejected on correctness: a tenant may
  have customized its map (added or removed a field). The DB union reflects the tenant's actual configuration;
  the static defaults can both over- and under-report.
- **Mutate `getEncryptedFieldNames(org=null)` semantics in place** (instead of a new method). Workable but
  changes the behavior of an existing structural-interface method and bypasses its `getMap` caching for the
  single-org fast path. A new additive method keeps the single-org path byte-for-byte unchanged.

## Decisions (resolved at the Open-Questions gate)

- **D1 — Fix boundary: detection only.** Fix the detection in the query engines. Do not change how encryption
  maps are seeded; the per-org map model stays as-is. No data migration.
- **D2 — Unrestricted scope: tenant-wide union.** Add an **additive** encryption-service capability that returns
  the union of encrypted field names across the orgs in scope — or all orgs of the tenant when the scope is
  unrestricted (`organizationIds = null`). This is the only option that fixes the reported superadmin/all-orgs
  scenario.
- **D3 — Performance: ship as-is + follow-up.** The encrypted-sort path already loads all matching rows into
  memory before paginating (same as today's single-org behavior). Accept that for now; record a bounded-result
  guardrail as a separate follow-up.

## Proposed Solution & Design

Resolve encrypted sort fields against the **scope** rather than a single org. Three coordinated, additive
changes; the safe invariant is unchanged: `requiresPlaintextSort = true` only affects performance (in-memory
sort over decrypted rows), never correctness — so over-detection is always safe.

### 1. New encryption-service capability (additive)

Add an **optional** method to the structural `QueryEncryptionService` type
(`packages/shared/src/lib/query/encrypted-sort.ts`) and to the inline `EncryptionResolver` types in both engines
(`engine.ts:30-34`, `query_index/lib/engine.ts:99-103`):

```ts
getEncryptedFieldNamesForScope?: (
  entityId: EntityId,
  tenantId?: string | null,
  organizationIds?: readonly string[] | null, // null = unrestricted (all orgs of the tenant)
) => Promise<readonly string[]>
```

Implement it on the concrete `TenantDataEncryptionService`
(`packages/shared/src/lib/encryption/tenantDataEncryptionService.ts`): one parameterized query over
`encryption_maps`, unioning `fields_json` across the relevant rows (mirrors `getMap` semantics but as a union
instead of first-match):

- `organizationIds` is a concrete array → rows where
  `(tenant_id IS NOT DISTINCT FROM ? AND (organization_id IN (…) OR organization_id IS NULL))`
  `OR (tenant_id IS NULL AND organization_id IS NULL)`.
- `organizationIds` is `null` (unrestricted) → rows where
  `tenant_id IS NOT DISTINCT FROM ?` (all orgs of the tenant + tenant-level)
  `OR (tenant_id IS NULL AND organization_id IS NULL)` (global).
- `is_active = true AND deleted_at IS NULL` always. Return `[]` when encryption is disabled (`isEnabled()`).
- Build the `IN (…)` list with parameter placeholders (no array-binding driver assumptions); de-duplicate the
  returned field names.
- `tenantId = null` → match global rows only (`tenant_id IS NULL AND organization_id IS NULL`), consistent with
  `getMap`'s last candidate.
- **Caching (v1): none.** Unlike `getMap` (memo + miss cache), the union method issues one direct read per call.
  It only runs on encrypted-sort requests in multi/all-org scope, so the cost is bounded. A tenant-scoped cache
  invalidated together with `invalidateMap` is deferred to the D3 follow-up.

### 2. Scope-aware resolver

Extend `resolveEncryptedSortFields` with a new **optional trailing** param `organizationIds`:

```ts
export async function resolveEncryptedSortFields(
  service, entity, sortFields, tenantId?, organizationId?, organizationIds?: readonly string[] | null,
): Promise<Set<string>>
```

Resolution order (backward compatible):
- If a concrete single `organizationId` is provided → use existing `getEncryptedFieldNames` (unchanged path).
- Else if the service exposes `getEncryptedFieldNamesForScope` → call it with `organizationIds` (may be `null`).
- Else → fall back to `getEncryptedFieldNames(entity, tenantId, null)` (today's best-effort behavior).

The candidate-matching / field-name normalization logic (`fieldNameCandidates`) is reused unchanged.

### 3. Engine call-site wiring

In both engines pass `opts.organizationIds` through. `fallbackOrgId` stays (still used by the decrypt path at
`engine.ts:909`):

```ts
const encryptedSortFields = await resolveEncryptedSortFields(
  encryptionService, entity, sortFields, opts.tenantId ?? null, fallbackOrgId, opts.organizationIds ?? null,
)
```

Behavior matrix after the fix:

| Scope | `organizationId` | `organizationIds` | Detection used | Result |
|-------|------------------|-------------------|----------------|--------|
| Single org | set | — | `getEncryptedFieldNames(org)` (unchanged) | in-memory sort ✅ |
| Multi-org (explicit list) | null | `[a,b,…]` | scope union over list (+tenant/global) | in-memory sort ✅ |
| All orgs (unrestricted) | null | null | scope union over whole tenant | in-memory sort ✅ |

## Risks & Impact Review

| Risk | Severity | Impact | Mitigation |
|------|----------|--------|------------|
| In-memory sort over large all-orgs result set | Medium | Encrypted-column sort loads all matching rows before pagination; result set is larger in all-orgs | Accepted (D3) — identical mechanism to today's single-org path; bounded-result guardrail tracked as follow-up |
| Union-query correctness vs `getMap` semantics | Medium | Under-detection → bug persists; over-detection → only a perf cost (always safe) | Mirror `getMap` candidate rows (org-in-scope OR tenant-level `NULL` OR global); cover with a dedicated unit test |
| Asymmetric engine fix | Medium | Fixing one engine but not the other leaves the active path broken | Edit both call sites in the same change; add a regression test to each engine's suite |
| New per-request query (no cache) | Low | Minor latency on encrypted-sort list requests in multi/all-org scope | Acceptable v1; caching is an isolated follow-up |
| Test-harness mock drift | Low | Existing engine tests mock the service structurally | New optional member keeps old mocks compiling; add the method only to new-test mocks |

No High risks. No new cross-module coupling (shared service stays in shared; the core engine consumes it via the
existing DI resolver). No schema, search-index, API, or event impact.

## Implementation Plan

### Phase 1 — Encryption-service capability (`@open-mercato/shared`)
1. Add optional `getEncryptedFieldNamesForScope` to `QueryEncryptionService` in `encrypted-sort.ts`.
2. Add the same optional member to the `EncryptionResolver` inline types in
   `packages/shared/src/lib/query/engine.ts` and `packages/core/src/modules/query_index/lib/engine.ts`.
3. Implement `getEncryptedFieldNamesForScope` on `TenantDataEncryptionService` (parameterized union query;
   `isEnabled()` guard; dedupe).
4. Unit tests (`packages/shared/.../__tests__`): union across multiple orgs; includes tenant-level (`org=null`)
   and global rows; `null` organizationIds → tenant-wide union; returns `[]` when disabled.

### Phase 2 — Scope-aware resolver + engine wiring (`shared` + `core`)
5. Extend `resolveEncryptedSortFields` signature + resolution order (Design §2). Keep single-org path identical.
6. Update the call sites in both engines to pass `opts.organizationIds` (Design §3).
7. Unit tests for `resolveEncryptedSortFields`: single-org path unchanged; `organizationId = null` +
   `organizationIds` array detects the field; `organizationIds = null` uses the scope method; graceful fallback
   when the service lacks the new method.

### Phase 3 — Integration / regression guard
8. Integration test: customers companies list sorted by encrypted `display_name` ASC and DESC in
   **All organizations** scope returns alphabetical order. Self-contained fixtures across ≥2 orgs (create in
   setup, clean up in teardown), encryption enabled. Cover the active query-engine path (`HybridQueryEngine`,
   with `BasicQueryEngine` fallback exercised by unit tests in Phase 2).

### Phase 4 — Docs & follow-up
9. Note the all-orgs encrypted-sort behavior where encrypted sorting is documented (query/encryption AGENTS or
   the encryption doc), and file a follow-up for the D3 bounded-result guardrail.

## Test Coverage (affected paths)

API paths:
- `GET /api/customers/companies` (and structurally identical `GET /api/customers/people`) — list with
  `sortField=display_name&sortDir=asc|desc` under all-orgs scope.

UI paths:
- `/backend/customers/companies` — DataTable Name column sort while "All organizations" is selected in the org
  switcher (manual QA per `needs-qa`).

Unit/integration:
- `TenantDataEncryptionService.getEncryptedFieldNamesForScope` (Phase 1).
- `resolveEncryptedSortFields` scope behavior (Phase 2).
- All-orgs encrypted-sort integration test (Phase 3).

## Migration & Backward Compatibility

**No migration required.** Per `BACKWARD_COMPATIBILITY.md` this is **additive-only**:
- New `getEncryptedFieldNamesForScope?` is an **optional** member on a structural type / DI service interface —
  BC §9 explicitly permits adding optional methods to existing service interfaces. Existing implementations and
  callers are unaffected.
- `resolveEncryptedSortFields` gains an **optional trailing** parameter — existing calls compile and behave
  identically (only 2 internal callers: both query engines).
- These symbols are not listed in `BACKWARD_COMPATIBILITY.md` or any package `AGENTS.md`, so they are not a
  documented public-contract surface.
- No changes to event IDs, API routes, DB schema, DI keys, ACL features, or seeding. Existing tenants need no
  data backfill — the read-path detection change applies immediately.

## Implementation Status

| Phase | Status | Date | Notes |
|-------|--------|------|-------|
| Phase 1 — Encryption-service capability | Done | 2026-06-19 | `getEncryptedFieldNamesForScope` added to `TenantDataEncryptionService` + optional member on `QueryEncryptionService` and both engines' `EncryptionResolver`; unit test added |
| Phase 2 — Scope-aware resolver + engine wiring | Done | 2026-06-19 | `resolveEncryptedSortFields` scope param + resolution order; both engine call sites pass `opts.organizationIds`; resolver unit test + all-orgs regression in `engine.test.ts` and `hybrid-engine.test.ts` |
| Phase 3 — Integration / regression guard | Done | 2026-06-19 | `TC-CRM-3342-all-orgs-encrypted-sort.spec.ts` added (superadmin + `om_selected_org=__all__`, companies across 2 orgs, ASC/DESC). Parses + discovered via Playwright `--list`; not executed here (needs DB/app) — runs in CI/QA |
| Phase 4 — Docs & follow-up | Done | 2026-06-19 | "Sorting encrypted columns" section added to `query-engine.mdx`; D3 follow-up recorded in Out of Scope |

### Verification (Phases 1–2)
- [x] `@open-mercato/shared` typecheck — clean
- [x] `@open-mercato/core` typecheck — clean (Node 24 + `yarn generate`)
- [x] `yarn build:packages` — 21/21
- [x] Unit tests — shared encryption+query 225/225 (incl. new `getEncryptedFieldNamesForScope` + `encrypted-sort` suites); core query_index 66/66 (incl. hybrid all-orgs regression)
- [ ] Lint — blocked by a pre-existing environment break (`eslint-plugin-react` vs ESLint 10.5.0 fails on untouched files such as `next.config.ts`); not introduced by this change

## Out of Scope

- Re-seeding existing encryption maps to tenant-level (`organization_id = null`).
- Any change to per-row decryption (already correct).
- A bounded-result/memory guardrail for encrypted-column sorts (tracked as the D3 follow-up).
