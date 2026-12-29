import express from 'express'
import request from 'supertest'
import { GraphQLError, parse, validate, buildSchema as gqlBuildSchema } from 'graphql'
import { mockDeep } from 'jest-mock-extended'
import { PrismaClient } from '@prisma/client'

// Capture ApolloServer constructor options so we can test formatError, validationRules, and complexityPlugin hermetically.
let capturedApolloOptions: any = null
jest.mock('@apollo/server', () => ({
  ApolloServer: jest.fn((opts: any) => {
    capturedApolloOptions = opts
    return { start: jest.fn(), stop: jest.fn() }
  })
}))

jest.mock('type-graphql', () => {
  const actual = jest.requireActual('type-graphql')
  return {
    ...actual,
    buildSchema: jest.fn(async () => gqlBuildSchema(`
      type Query {
        hello: String
        dept: Dept
      }
      type Dept {
        id: ID!
        child: Dept
      }
    `))
  }
})

import { createApolloServer } from '@main/config/apollo'
import { configureRoutes } from '@main/config/routes'
import { RequireFeatureFlag, FEATURE_FLAGS } from '@main/featureFlags'

describe('config/apollo.ts', () => {
  beforeEach(() => {
    capturedApolloOptions = null
  })

  it('creates ApolloServer with depth limit, complexity plugin, and error masking in formatError', async () => {
    const bundle = await createApolloServer()
    expect(bundle.server).toBeDefined()
    expect(bundle.schema).toBeDefined()
    expect(capturedApolloOptions).toBeTruthy()
    expect(capturedApolloOptions.csrfPrevention).toBe(true)

    const { formatError, validationRules, plugins } = capturedApolloOptions

    // Error masking
    const unauth = formatError({ message: 'Unauthorized access', extensions: { code: 'UNAUTHORIZED' } })
    expect(unauth).toBeInstanceOf(GraphQLError)
    expect(unauth.message).toBe('Not authorized')
    expect(unauth.extensions.code).toBe('UNAUTHORIZED')

    const forbidden = formatError({ message: 'secret detail', extensions: { code: 'FORBIDDEN' } })
    expect(forbidden.message).toBe('Access denied')
    expect(forbidden.extensions.code).toBe('FORBIDDEN')

    const notFound = formatError({ message: 'row missing', extensions: { code: 'NOT_FOUND' } })
    expect(notFound.message).toBe('Resource not found')
    expect(notFound.extensions.code).toBe('NOT_FOUND')

    const badInput = formatError({ message: 'Invalid name', extensions: { code: 'BAD_USER_INPUT' } })
    expect(badInput.message).toBe('Invalid name')
    expect(badInput.extensions.code).toBe('BAD_USER_INPUT')

    const internal = formatError({ message: 'ENOENT /var/lib/infinibay/secret.qcow2', extensions: { code: 'INTERNAL_SERVER_ERROR' } })
    expect(internal.message).toBe('Internal server error')
    expect(internal.extensions.code).toBe('INTERNAL_SERVER_ERROR')

    // Depth limit validation rule accepts shallow query and rejects deeply nested (>12) query
    const shallowDoc = parse('{ dept { id child { id } } }')
    expect(validate(bundle.schema, shallowDoc, validationRules)).toHaveLength(0)

    let deep = 'id'
    for (let i = 0; i < 14; i++) deep = `child { ${deep} }`
    const deepDoc = parse(`{ dept { ${deep} } }`)
    const deepErrors = validate(bundle.schema, deepDoc, validationRules)
    expect(deepErrors.length).toBeGreaterThan(0)
    expect(deepErrors[0].message).toMatch(/Query is too deep/)

    // Fragment spread handling in depth rule
    const fragDoc = parse(`
      fragment D on Dept { id child { id } }
      query Q { dept { ...D ... on Dept { id } } }
    `)
    expect(validate(bundle.schema, fragDoc, validationRules)).toHaveLength(0)

    // Complexity plugin executes didResolveOperation cleanly on normal query
    const complexityPlugin = plugins[0]
    const hooks = await complexityPlugin.requestDidStart()
    await expect(hooks.didResolveOperation({
      request: { operationName: undefined, variables: {} },
      document: shallowDoc
    })).resolves.toBeUndefined()
  })
})

describe('config/routes.ts', () => {
  it('mounts /health and returns 200 OK', async () => {
    const app = express()
    configureRoutes(app)

    const res = await request(app).get('/health')
    expect(res.status).toBe(200)
    expect(res.text).toBe('OK')
  })
})

describe('featureFlags decorator & index', () => {
  it('exports registry symbols and enforces RequireFeatureFlag middleware', async () => {
    expect(Array.isArray(FEATURE_FLAGS)).toBe(true)

    // Extract middleware registered by @RequireFeatureFlag via type-graphql metadata storage
    const { getMetadataStorage } = require('type-graphql')
    const beforeLen = getMetadataStorage().middlewares.length

    class DummyResolver {
      @RequireFeatureFlag('ha_cluster')
      async run () { return 'ok' }
    }
    void DummyResolver

    const added = getMetadataStorage().middlewares.slice(beforeLen)
    expect(added.length).toBeGreaterThanOrEqual(1)
    const entry = added[added.length - 1]
    const mw = typeof entry.middleware === 'function' ? entry.middleware : entry.middlewares?.[0]

    const prisma = mockDeep<PrismaClient>()
    // Flag disabled -> ForbiddenError
    prisma.featureFlag.findUnique.mockResolvedValueOnce({ key: 'ha_cluster', enabled: false } as any)
    await expect(mw({ context: { prisma } } as any, jest.fn())).rejects.toThrow(/not enabled/i)

    // Flag enabled -> calls next()
    prisma.featureFlag.findUnique.mockResolvedValueOnce({ key: 'ha_cluster', enabled: true } as any)
    const next = jest.fn().mockResolvedValue('allowed')
    const out = await mw({ context: { prisma } } as any, next)
    expect(out).toBe('allowed')
    expect(next).toHaveBeenCalledTimes(1)
  })
})
