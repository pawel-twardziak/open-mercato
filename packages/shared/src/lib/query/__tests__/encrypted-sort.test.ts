import { resolveEncryptedSortFields, type QueryEncryptionService } from '../encrypted-sort'

const ENTITY = 'customers:customer_entity'

describe('resolveEncryptedSortFields', () => {
  it('uses the single-organization lookup when an organizationId is provided', async () => {
    const getEncryptedFieldNames = jest.fn(async () => ['display_name'])
    const getEncryptedFieldNamesForScope = jest.fn(async () => [])
    const service: QueryEncryptionService = { getEncryptedFieldNames, getEncryptedFieldNamesForScope }

    const result = await resolveEncryptedSortFields(service, ENTITY, ['display_name'], 't1', 'org1', ['org1'])

    expect(result).toEqual(new Set(['display_name']))
    expect(getEncryptedFieldNames).toHaveBeenCalledWith(ENTITY, 't1', 'org1')
    expect(getEncryptedFieldNamesForScope).not.toHaveBeenCalled()
  })

  it('uses the scope lookup with the org list when no single organizationId is resolved (multi-org)', async () => {
    const getEncryptedFieldNames = jest.fn(async () => [])
    const getEncryptedFieldNamesForScope = jest.fn(async () => ['display_name'])
    const service: QueryEncryptionService = { getEncryptedFieldNames, getEncryptedFieldNamesForScope }

    const result = await resolveEncryptedSortFields(service, ENTITY, ['display_name'], 't1', null, ['org1', 'org2'])

    expect(result).toEqual(new Set(['display_name']))
    expect(getEncryptedFieldNamesForScope).toHaveBeenCalledWith(ENTITY, 't1', ['org1', 'org2'])
  })

  it('uses the scope lookup with null orgs for the unrestricted "all organizations" scope', async () => {
    const getEncryptedFieldNamesForScope = jest.fn(async () => ['display_name'])
    const service: QueryEncryptionService = { getEncryptedFieldNamesForScope }

    const result = await resolveEncryptedSortFields(service, ENTITY, ['display_name'], 't1', null, null)

    expect(result).toEqual(new Set(['display_name']))
    expect(getEncryptedFieldNamesForScope).toHaveBeenCalledWith(ENTITY, 't1', null)
  })

  it('falls back to the tenant-level single lookup when the service lacks the scope method', async () => {
    const getEncryptedFieldNames = jest.fn(async () => ['display_name'])
    const service: QueryEncryptionService = { getEncryptedFieldNames }

    const result = await resolveEncryptedSortFields(service, ENTITY, ['display_name'], 't1', null, ['org1'])

    expect(result).toEqual(new Set(['display_name']))
    expect(getEncryptedFieldNames).toHaveBeenCalledWith(ENTITY, 't1', null)
  })

  it('returns an empty set when encryption is disabled', async () => {
    const getEncryptedFieldNamesForScope = jest.fn(async () => ['display_name'])
    const service: QueryEncryptionService = { getEncryptedFieldNamesForScope, isEnabled: () => false }

    const result = await resolveEncryptedSortFields(service, ENTITY, ['display_name'], 't1', null, null)

    expect(result).toEqual(new Set())
    expect(getEncryptedFieldNamesForScope).not.toHaveBeenCalled()
  })

  it('never treats custom-field sorts as encrypted base fields', async () => {
    const getEncryptedFieldNamesForScope = jest.fn(async () => ['display_name'])
    const service: QueryEncryptionService = { getEncryptedFieldNamesForScope }

    const result = await resolveEncryptedSortFields(service, ENTITY, ['cf:priority', 'display_name'], 't1', null, null)

    expect(result).toEqual(new Set(['display_name']))
  })
})
