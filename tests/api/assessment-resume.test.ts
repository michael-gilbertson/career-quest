import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth/identity', () => ({ getOrCreateUserId: vi.fn() }))
vi.mock('@/db', () => ({ db: { select: vi.fn(), update: vi.fn(), insert: vi.fn() } }))

import { db } from '@/db'
import { getOrCreateUserId } from '@/lib/auth/identity'
import { POST as postResponse } from '@/app/api/assessment/response/route'
import { GET, POST as postSession } from '@/app/api/assessment/session/route'
import { items } from '@/app/_data/items'
import { ENGINE_VERSION, initialPosterior, type ResponseChoice } from '@/lib/assessment'
import { setupSession } from './assessment-harness'
import { at } from '@/__tests__/at'

const DAY_MS = 86_400_000

function request(path: string, body: string) {
  return new Request(`http://x/api/assessment/${path}`, { method: 'POST', body })
}

describe('assessment progress across responses and resume', () => {
  beforeEach(() => vi.resetAllMocks())

  it('counts answers but not skips, and caches the posterior it returns', async () => {
    const state = setupSession()
    let itemId = state.first.id
    const counts: number[] = []
    for (const choice of [1, null, 2] as ResponseChoice[]) {
      const body = await (await state.submit(itemId, choice)).json()
      counts.push(body.itemsAnswered)
      expect(state.session.posterior).toEqual(body.posteriorSnapshot)
      itemId = body.item.id
    }
    expect(counts).toEqual([1, 1, 2])
  })

  it('keeps the grade band when it replays a session', async () => {
    const state = setupSession('middle')
    let itemId = state.first.id
    for (let i = 0; i < 12; i++) {
      const body = await (await state.submit(itemId, 1)).json()
      const next = items.find(item => item.id === body.item.id)
      expect(next?.minGradeBand).toBe('middle')
      expect(body.posteriorSnapshot.workValues.WC.variance).toBeGreaterThan(1)
      itemId = body.item.id
    }
    const { active } = await (await GET()).json()
    expect(active).toMatchObject({ gradeBand: 'middle', itemsAnswered: 12, item: { id: itemId } })
  })

  it('rejects an answer to an item that was never shown', async () => {
    const state = setupSession()
    const response = await state.submit(at(items, 5).id, 1)
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'Item not outstanding in this session' })
    expect(state.rows).toHaveLength(1)
    expect(at(state.rows, 0).respondedAt).toBeNull()
  })

  it('has no item to resume when every submitted item has left the bank', async () => {
    const state = setupSession()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    Object.assign(at(state.rows, 0), { itemId: 'retired-item', choice: 1, respondedAt: new Date() })
    const response = await GET()
    expect(response.status).toBe(200)
    expect((await response.json()).active).toMatchObject({ item: null, itemsAnswered: 1 })
    expect(state.rows).toHaveLength(1)
  })
})

describe('assessment request handling', () => {
  beforeEach(() => vi.resetAllMocks())

  it('answers 404 for a session that is not active', async () => {
    const state = setupSession()
    state.session.abandonedAt = new Date()
    const response = await state.submit(state.first.id, 1)
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Session not found or inactive' })
    expect(at(state.rows, 0).respondedAt).toBeNull()
  })

  it.each([[DAY_MS, 200], [DAY_MS + 1, 400]])('limits responseMs to one day: %s gives %s', async (responseMs, status) => {
    const state = setupSession()
    const body = JSON.stringify({ sessionId: state.session.id, itemId: state.first.id, choice: 1, responseMs })
    expect((await postResponse(request('response', body))).status).toBe(status)
  })

  it.each([
    ['response', postResponse, 'not json', 'Invalid body'],
    ['session', postSession, '{"gradeBand":"kindergarten"}', 'Invalid gradeBand'],
  ])('explains a rejected %s body', async (path, post, body, error) => {
    setupSession()
    const response = await post(request(path, body))
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error })
  })

  it.each([
    ['POST response', () => postResponse(request('response', '{}')), 'Failed to record response'],
    ['POST session', () => postSession(request('session', '{}')), 'Failed to create session'],
    ['GET session', () => GET(), 'Failed to load session'],
  ])('%s answers 500 when the user lookup fails', async (_name, call, error) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.mocked(getOrCreateUserId).mockRejectedValue(new Error('auth unavailable'))
    const response = await call()
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error })
  })
})

describe('starting a session', () => {
  beforeEach(() => vi.resetAllMocks())

  function captureInserts() {
    const inserted: unknown[] = []
    vi.mocked(getOrCreateUserId).mockResolvedValue({ id: 'u1', isGuest: false })
    vi.mocked(db.update).mockReturnValue({ set: () => ({ where: async () => undefined }) } as never)
    vi.mocked(db.insert).mockReturnValue({
      values: (values: unknown) => {
        inserted.push(values)
        return Object.assign(Promise.resolve(), { returning: async () => [{ id: 'new-session' }] })
      },
    } as never)
    return inserted
  }

  it.each(['middle', 'early-hs', 'late-hs', 'college'] as const)('stores the %s grade band with its starting posterior', async (gradeBand) => {
    const inserted = captureInserts()
    const response = await postSession(request('session', JSON.stringify({ gradeBand })))
    const { item } = await response.json()
    expect(inserted).toEqual([
      { userId: 'u1', gradeBand, engineVersion: ENGINE_VERSION, posterior: initialPosterior({ gradeBand }), inconsistency: false },
      { sessionId: 'new-session', itemId: item.id, position: 1 },
    ])
  })

  it.each(['{"gradeBand":null}', 'not json'])('starts without a grade band from %s', async (body) => {
    const inserted = captureInserts()
    expect((await postSession(request('session', body))).status).toBe(200)
    expect(inserted[0]).toMatchObject({ gradeBand: null, posterior: initialPosterior() })
  })
})
