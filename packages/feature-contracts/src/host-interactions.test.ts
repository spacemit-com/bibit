import { describe, expect, expectTypeOf, it } from 'vitest'
import {
  isFeatureInteractionSnapshotV1,
  type FeatureInteractionOutcomeV1,
  type FeatureInteractionRequestV1,
} from './host-interactions'

const validRequest = (): Record<string, unknown> => ({
  id: 'req-1',
  revision: 'rev-1',
  title: 'A durable request',
  message: 'The provider needs a key again.',
  primaryAction: {
    label: 'Open Providers',
    target: {
      kind: 'settings',
      contributionId: 'providers',
      subpath: 'provider',
      search: { providerId: 'custom:mine' },
    },
  },
})

const validSnapshot = (
  requests: unknown[] = [validRequest()]
): Record<string, unknown> => ({ protocolVersion: 1, requests })

const accepts = (snapshot: unknown) =>
  expect(isFeatureInteractionSnapshotV1(snapshot)).toBe(true)
const rejects = (snapshot: unknown) =>
  expect(isFeatureInteractionSnapshotV1(snapshot)).toBe(false)

const withRequest = (mutate: (request: Record<string, unknown>) => void) => {
  const request = validRequest()
  mutate(request)
  return validSnapshot([request])
}

const targetOf = (request: Record<string, unknown>) =>
  (request.primaryAction as { target: Record<string, unknown> }).target

const manyRequests = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    ...validRequest(),
    id: `req-${index}`,
  }))

const manyKeys = (count: number) =>
  Object.fromEntries(
    Array.from({ length: count }, (_, index) => [
      `key-${index}`,
      `value-${index}`,
    ])
  )

describe('Feature interaction snapshot contract', () => {
  it('accepts a bounded snapshot, an empty withdrawal snapshot and array search values', () => {
    accepts(validSnapshot())
    accepts({ protocolVersion: 1, requests: [] })
    accepts(
      validSnapshot([validRequest(), { ...validRequest(), id: 'req-2' }])
    )
    accepts(
      withRequest(request => {
        targetOf(request).search = { tags: ['a', 'b'] }
      })
    )
    accepts(validSnapshot(manyRequests(16)))
  })

  it('rejects an unbounded or malformed snapshot envelope', () => {
    rejects(undefined)
    rejects(null)
    rejects([])
    rejects('snapshot')
    rejects({})
    rejects({ protocolVersion: 2, requests: [] })
    rejects({ protocolVersion: '1', requests: [] })
    rejects({ protocolVersion: 1, requests: {} })
    rejects({ protocolVersion: 1, requests: [], extra: true })
    rejects(validSnapshot(manyRequests(17)))
  })

  it('rejects malformed requests and duplicate ids', () => {
    rejects(validSnapshot([{ ...validRequest(), extra: true }]))
    rejects(validSnapshot([{ ...validRequest(), id: '' }]))
    rejects(validSnapshot([{ ...validRequest(), id: '   ' }]))
    rejects(validSnapshot([{ ...validRequest(), id: 'x'.repeat(129) }]))
    rejects(validSnapshot([{ ...validRequest(), revision: 'x'.repeat(129) }]))
    rejects(validSnapshot([{ ...validRequest(), title: 'x'.repeat(121) }]))
    rejects(validSnapshot([{ ...validRequest(), message: 'x'.repeat(2001) }]))
    rejects(
      validSnapshot([{ ...validRequest(), message: 'bad\u0001message' }])
    )
    rejects(validSnapshot([validRequest(), validRequest()]))
    for (const field of [
      'id',
      'revision',
      'title',
      'message',
      'primaryAction',
    ]) {
      const request = validRequest()
      delete request[field]
      rejects(validSnapshot([request]))
    }
  })

  it('accepts multiline messages but rejects control characters elsewhere', () => {
    accepts(
      validSnapshot([
        { ...validRequest(), message: 'Line one\nLine two\tTabbed' },
      ])
    )
    rejects(
      validSnapshot([{ ...validRequest(), title: 'Line\nBreak' }])
    )
  })

  it('rejects malformed primary actions and targets', () => {
    rejects(
      withRequest(request => {
        delete request.primaryAction
      })
    )
    rejects(
      withRequest(request => {
        ;(request.primaryAction as Record<string, unknown>).extra = true
      })
    )
    rejects(
      withRequest(request => {
        delete (request.primaryAction as Record<string, unknown>).label
      })
    )
    rejects(
      withRequest(request => {
        ;(request.primaryAction as Record<string, unknown>).label = 'x'.repeat(
          81
        )
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).extra = true
      })
    )
    rejects(
      withRequest(request => {
        delete targetOf(request).kind
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).kind = 'other'
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).contributionId = ''
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).contributionId = 'x'.repeat(65)
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).contributionId = 'bad\u0001id'
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).subpath = 42
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).subpath = 'x'.repeat(1025)
      })
    )
    accepts(
      withRequest(request => {
        targetOf(request).subpath = 'x'.repeat(1024)
      })
    )
  })

  it('rejects a target kind that is not the page/settings string literal', () => {
    // `String(['page'])` is 'page', but an array kind is not the V1 shape and
    // must never reach the renderer as if it were a valid destination.
    rejects(
      withRequest(request => {
        targetOf(request).kind = ['page']
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).kind = { toString: () => 'page' }
      })
    )
  })

  it('bounds search entries and rejects unsafe keys', () => {
    accepts(
      withRequest(request => {
        targetOf(request).search = manyKeys(16)
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).search = manyKeys(17)
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).search = []
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).search = null
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).search = 'x'
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).search = { '': 'x' }
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).search = { '  ': 'x' }
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).search = { ['k'.repeat(65)]: 'x' }
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).search = { ['bad\u0001key']: 'x' }
      })
    )
    for (const key of ['__proto__', 'prototype', 'constructor', 'PROTOTYPE']) {
      rejects(
        withRequest(request => {
          targetOf(request).search = JSON.parse(`{"${key}":"x"}`)
        })
      )
    }
  })

  it('rejects credential-looking search keys without blocking values', () => {
    for (const key of [
      'apiKey',
      'api-key',
      'API_KEY',
      'x-api-key',
      'password',
      'secret',
      'token',
      'access_token',
      'Authorization',
    ]) {
      rejects(
        withRequest(request => {
          targetOf(request).search = { [key]: 'x' }
        })
      )
    }
    // The focus parameter legitimately carries the `apiKey` value.
    accepts(
      withRequest(request => {
        targetOf(request).search = { providerId: 'custom:mine', focus: 'apiKey' }
      })
    )
  })

  it('bounds search values and rejects non-string or control-character items', () => {
    accepts(
      withRequest(request => {
        targetOf(request).search = { q: 'x'.repeat(1024) }
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).search = { q: 'x'.repeat(1025) }
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).search = { q: 1 }
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).search = { q: 'bad\u0001value' }
      })
    )
    accepts(
      withRequest(request => {
        targetOf(request).search = {
          q: Array.from({ length: 16 }, (_, index) => `v${index}`),
        }
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).search = {
          q: Array.from({ length: 17 }, (_, index) => `v${index}`),
        }
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).search = { q: ['ok', 1] }
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).search = { q: ['x'.repeat(1025)] }
      })
    )
    rejects(
      withRequest(request => {
        targetOf(request).search = { q: ['bad\u0001value'] }
      })
    )
  })

  it('rejects non-plain request, target and search objects', () => {
    // Plain data only: a class instance or an inherited prototype could hide
    // getters or shadowed keys that the validator never inspects.
    rejects(
      validSnapshot([
        Object.assign(Object.create({ inherited: true }), validRequest()),
      ])
    )
    rejects(
      Object.assign(Object.create({ inherited: true }), validSnapshot())
    )
    rejects(
      withRequest(request => {
        targetOf(request).search = Object.assign(
          Object.create({ inherited: true }),
          { providerId: 'custom:mine' }
        )
      })
    )
    rejects(
      withRequest(request => {
        ;(request.primaryAction as Record<string, unknown>).target =
          Object.assign(Object.create({ inherited: true }), targetOf(request))
      })
    )
  })

  it('pins the receipt outcome contract', () => {
    expectTypeOf<FeatureInteractionOutcomeV1>().toEqualTypeOf<
      'presented' | 'opened' | 'dismissed' | 'failed'
    >()
    expectTypeOf<keyof FeatureInteractionRequestV1>().toEqualTypeOf<
      'id' | 'revision' | 'title' | 'message' | 'primaryAction'
    >()
  })
})
