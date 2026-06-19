import { expect, test, type APIRequestContext } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api';
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures';

// TC-CRM-3342 — regression for issue #3342.
// The customers `display_name` column is encrypted at rest, so the query engine
// must sort it in memory after decryption. In single-organization scope this
// works; in the "All organizations" scope (no single org, `organizationIds`
// resolved to null for an all-orgs-capable actor) the engine previously failed
// to recognize the field as encrypted and fell back to a SQL ORDER BY over
// ciphertext, yielding insertion-order rows. This test pins the user-facing
// contract: the Name column sorts alphabetically in the all-orgs scope.
//
// The bug only manifests when tenant data encryption is enabled (so the primary
// org's companies are stored as ciphertext). With encryption disabled the test
// still asserts the same contract, just without exercising the encrypted path.

function buildScopeCookie(tenantId: string, organizationId: string | null): string {
  const parts = [`om_selected_tenant=${encodeURIComponent(tenantId)}`];
  parts.push(`om_selected_org=${organizationId ? encodeURIComponent(organizationId) : '__all__'}`);
  return parts.join('; ');
}

async function apiRequestWithCookie(
  request: APIRequestContext,
  method: string,
  path: string,
  options: { token: string; cookie: string; data?: unknown },
) {
  return request.fetch(path, {
    method,
    headers: {
      Authorization: `Bearer ${options.token}`,
      'Content-Type': 'application/json',
      Cookie: options.cookie,
    },
    data: options.data,
  });
}

type CompanyListItem = { id?: string; display_name?: string; name?: string };
type CompanyListResponse = { items?: CompanyListItem[] };

test.describe('TC-CRM-3342: "All organizations" scope sorts the encrypted Name column', () => {
  test('orders companies alphabetically by Name in all-orgs scope (ASC and DESC)', async ({ request }) => {
    let token: string | null = null;
    let secondOrgId: string | null = null;
    const createdCompanyIds: string[] = [];

    const runTag = `qa3342-${Date.now()}`;
    // Names whose alphabetical order differs from creation order, interleaved
    // across two organizations so a ciphertext ORDER BY cannot accidentally pass.
    const plan: Array<{ name: string; org: 'primary' | 'second' }> = [
      { name: `${runTag}-cherry`, org: 'primary' },
      { name: `${runTag}-apple`, org: 'second' },
      { name: `${runTag}-mango`, org: 'primary' },
      { name: `${runTag}-banana`, org: 'second' },
    ];

    try {
      token = await getAuthToken(request, 'superadmin');
      const { tenantId, organizationId: primaryOrgId } = getTokenContext(token);
      expect(tenantId, 'Superadmin token should include a tenant context').toBeTruthy();
      expect(primaryOrgId, 'Superadmin token should include an organization context').toBeTruthy();

      const primaryCookie = buildScopeCookie(tenantId, primaryOrgId);

      const createOrgResponse = await apiRequestWithCookie(request, 'POST', '/api/directory/organizations', {
        token,
        cookie: primaryCookie,
        data: { name: `${runTag}-org`, tenantId },
      });
      expect(createOrgResponse.status(), 'POST /api/directory/organizations should return 201').toBe(201);
      const createOrgBody = await readJsonSafe<{ id?: string }>(createOrgResponse);
      secondOrgId = expectId(createOrgBody?.id, 'Organization create response should contain an id');

      const orgIdByKey: Record<'primary' | 'second', string> = { primary: primaryOrgId, second: secondOrgId };
      for (const entry of plan) {
        const response = await apiRequestWithCookie(request, 'POST', '/api/customers/companies', {
          token,
          cookie: buildScopeCookie(tenantId, orgIdByKey[entry.org]),
          data: { displayName: entry.name },
        });
        expect(response.status(), `POST /api/customers/companies should return 201 for ${entry.name}`).toBe(201);
        const body = await readJsonSafe<{ id?: string }>(response);
        createdCompanyIds.push(expectId(body?.id, 'Company create response should contain an id'));
      }

      const allOrgsCookie = buildScopeCookie(tenantId, null);
      const createdIds = new Set(createdCompanyIds);

      const fetchOrderedNames = async (sortDir: 'asc' | 'desc'): Promise<string[]> => {
        const response = await apiRequestWithCookie(
          request,
          'GET',
          `/api/customers/companies?sortField=name&sortDir=${sortDir}&pageSize=100`,
          { token, cookie: allOrgsCookie },
        );
        expect(response.status(), 'GET /api/customers/companies should return 200').toBe(200);
        const body = await readJsonSafe<CompanyListResponse>(response);
        const items = Array.isArray(body?.items) ? body!.items! : [];
        return items
          .filter((item) => typeof item.id === 'string' && createdIds.has(item.id))
          .map((item) => item.display_name ?? item.name ?? '');
      };

      const expectedAsc = plan.map((entry) => entry.name).sort((a, b) => a.localeCompare(b));

      const ascNames = await fetchOrderedNames('asc');
      expect(
        ascNames.length,
        'All created companies must appear in the all-organizations list (raise pageSize if this fails)',
      ).toBe(plan.length);
      expect(ascNames, 'Encrypted Name column must sort ascending in the all-organizations scope').toEqual(expectedAsc);

      const descNames = await fetchOrderedNames('desc');
      expect(descNames, 'Encrypted Name column must sort descending in the all-organizations scope').toEqual(
        [...expectedAsc].reverse(),
      );
    } finally {
      for (const id of createdCompanyIds) {
        await deleteGeneralEntityIfExists(request, token, '/api/customers/companies', id);
      }
      await deleteGeneralEntityIfExists(request, token, '/api/directory/organizations', secondOrgId);
    }
  });
});
