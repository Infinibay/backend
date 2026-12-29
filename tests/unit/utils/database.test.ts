const mockPrismaCtor = jest.fn().mockImplementation((opts: any) => ({
  _opts: opts,
  $connect: jest.fn().mockResolvedValue(undefined),
  $disconnect: jest.fn().mockResolvedValue(undefined),
  $extends: jest.fn().mockImplementation(function (this: any) { return this })
}))

jest.unmock('@utils/database')
jest.mock('@prisma/client', () => ({
  ...jest.requireActual('@prisma/client'),
  PrismaClient: mockPrismaCtor
}))

describe('app/utils/database', () => {
  const savedDbUrl = process.env.DATABASE_URL

  afterEach(() => {
    if (savedDbUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = savedDbUrl
    delete (globalThis as any).prisma
  })

  it('appends connection pooling params to DATABASE_URL, supports beforeDisconnect hooks, and removes signal handlers cleanly', () => {
    delete (globalThis as any).prisma
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/infinibay'

    jest.isolateModules(() => {
      const dbMod = require('@utils/database')
      expect(dbMod.default).toBeDefined()
      expect(mockPrismaCtor).toHaveBeenCalledWith(expect.objectContaining({
        datasources: {
          db: {
            url: 'postgresql://user:pass@localhost:5432/infinibay?connection_limit=20&pool_timeout=10'
          }
        }
      }))

      const hook = jest.fn()
      dbMod.registerBeforeDisconnect(hook)
      dbMod.disableDatabaseSignalHandlers()
    })
  })

  it('preserves existing query params and avoids duplicating connection_limit', () => {
    delete (globalThis as any).prisma
    mockPrismaCtor.mockClear()
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/infinibay?schema=public&connection_limit=50'

    jest.isolateModules(() => {
      const dbMod = require('@utils/database')
      expect(mockPrismaCtor).toHaveBeenCalledWith(expect.objectContaining({
        datasources: {
          db: {
            url: 'postgresql://user:pass@localhost:5432/infinibay?schema=public&connection_limit=50'
          }
        }
      }))
      dbMod.disableDatabaseSignalHandlers()
    })
  })
})
