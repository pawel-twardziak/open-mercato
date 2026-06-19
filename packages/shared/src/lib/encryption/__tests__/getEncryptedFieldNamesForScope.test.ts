import { TenantDataEncryptionService } from '../tenantDataEncryptionService'

type ExecuteMock = jest.Mock<Promise<unknown[]>, [string, unknown[]]>

function makeService(rows: unknown[]): { service: TenantDataEncryptionService; execute: ExecuteMock } {
  const execute: ExecuteMock = jest.fn(async () => rows)
  const em = { getConnection: () => ({ execute }) } as unknown as ConstructorParameters<
    typeof TenantDataEncryptionService
  >[0]
  const service = new TenantDataEncryptionService(em)
  jest.spyOn(service, 'isEnabled').mockReturnValue(true)
  return { service, execute }
}

describe('TenantDataEncryptionService.getEncryptedFieldNamesForScope', () => {
  it('returns an empty list without querying when encryption is disabled', async () => {
    const { service, execute } = makeService([])
    jest.spyOn(service, 'isEnabled').mockReturnValue(false)
    const result = await service.getEncryptedFieldNamesForScope('customers:customer_entity', 't1', ['org1'])
    expect(result).toEqual([])
    expect(execute).not.toHaveBeenCalled()
  })

  it('unions encrypted field names across the scoped organizations, deduplicating', async () => {
    const { service, execute } = makeService([
      { fields_json: [{ field: 'display_name' }, { field: 'primary_email' }] },
      { fields_json: [{ field: 'display_name' }, { field: 'primary_phone' }] },
    ])
    const result = await service.getEncryptedFieldNamesForScope('customers:customer_entity', 't1', ['org1', 'org2'])
    expect(new Set(result)).toEqual(new Set(['display_name', 'primary_email', 'primary_phone']))

    const [sql, params] = execute.mock.calls[0]
    expect(sql).toContain('from encryption_maps')
    expect(sql).toContain('organization_id in (?, ?)')
    expect(sql).toContain('tenant_id is null and organization_id is null')
    expect(params).toEqual(['customers:customer_entity', 't1', 'org1', 'org2'])
  })

  it('queries tenant-wide (no IN clause) when organizationIds is null', async () => {
    const { service, execute } = makeService([{ fields_json: [{ field: 'display_name' }] }])
    const result = await service.getEncryptedFieldNamesForScope('customers:customer_entity', 't1', null)
    expect(result).toEqual(['display_name'])

    const [sql, params] = execute.mock.calls[0]
    expect(sql).not.toContain('organization_id in (')
    expect(sql).toContain('tenant_id is not distinct from ?')
    expect(params).toEqual(['customers:customer_entity', 't1'])
  })

  it('reads camelCase fieldsJson rows and skips blank field names', async () => {
    const { service } = makeService([{ fieldsJson: [{ field: 'display_name' }, { field: '   ' }, {}] }])
    const result = await service.getEncryptedFieldNamesForScope('customers:customer_entity', 't1', ['org1'])
    expect(result).toEqual(['display_name'])
  })

  it('returns an empty list when the connection cannot execute', async () => {
    const em = { getConnection: () => ({}) } as unknown as ConstructorParameters<
      typeof TenantDataEncryptionService
    >[0]
    const service = new TenantDataEncryptionService(em)
    jest.spyOn(service, 'isEnabled').mockReturnValue(true)
    const result = await service.getEncryptedFieldNamesForScope('customers:customer_entity', 't1', ['org1'])
    expect(result).toEqual([])
  })
})
