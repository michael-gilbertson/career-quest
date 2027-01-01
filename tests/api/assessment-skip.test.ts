import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth/identity', () => ({ getOrCreateUserId: vi.fn() }))
vi.mock('@/db', () => ({ db: { select: vi.fn(), update: vi.fn(), insert: vi.fn() } }))

import { and, eq, isNull } from 'drizzle-orm'
import { db } from '@/db'
import { assessmentResponses, assessmentSessions } from '@/db/schema'
import { GET } from '@/app/api/assessment/session/route'
import { GET as getResult } from '@/app/api/assessment/result/route'
import { GET as getHistory } from '@/app/api/assessment/responses/route'
import { type ResponseChoice } from '@/lib/assessment'
import { setupSession } from './assessment-harness'
import { at } from '@/__tests__/at'

describe('assessment skip persistence and replay', () => {
  beforeEach(() => vi.resetAllMocks())

  it('skips the first item successfully without counting an answer', async () => {
    const state = setupSession()
    const response = await state.submit(state.first.id, null)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.kind).toBe('next')
    expect(body.item.id).not.toBe(state.first.id)
    expect(body.itemsAnswered).toBe(0)
    expect(at(state.rows, 0)).toMatchObject({ choice: null, respondedAt: expect.any(Date), responseMs: 1234 })
    expect(at(state.rows, 1)).toMatchObject({ itemId: body.item.id, respondedAt: null })
  })

  it.each([{ answers: [] }, { answers: [1] }, { answers: [1, 2] }] as { answers: ResponseChoice[] }[])('advances consecutive skips after $answers and resumes the unseen item', async ({ answers }) => {
    const state = setupSession()
    let currentId = state.first.id
    const seen = new Set<string>()
    for (const choice of [...answers, null, null]) {
      seen.add(currentId)
      const response = await state.submit(currentId, choice)
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.kind).toBe('next')
      expect(seen.has(body.item.id)).toBe(false)
      currentId = body.item.id
    }
    const resumed = await GET()
    expect(resumed.status).toBe(200)
    const { active } = await resumed.json()
    expect(active.item.id).toBe(currentId)
    expect(seen.has(active.item.id)).toBe(false)
    expect(active.itemsAnswered).toBe(answers.length)
  })

  it('rejects a stale answer to a submitted skip and preserves the logged skip', async () => {
    const state = setupSession()
    expect((await state.submit(state.first.id, null)).status).toBe(200)
    expect((await state.submit(state.first.id, 1)).status).toBe(409)
    expect(at(state.rows, 0)).toMatchObject({ choice: null, respondedAt: expect.any(Date) })
    expect(state.rows).toHaveLength(2)
    expect(state.shownWhere).toHaveBeenLastCalledWith(and(
      eq(assessmentResponses.sessionId, state.session.id),
      eq(assessmentResponses.itemId, state.first.id),
      isNull(assessmentResponses.respondedAt),
    ))
  })

  it('recovers the old first-skip failure with no outstanding row', async () => {
    const state = setupSession()
    at(state.rows, 0).respondedAt = new Date()
    const { active } = await (await GET()).json()
    expect(active.item.id).not.toBe(state.first.id)
    expect(active.itemsAnswered).toBe(0)
    expect(state.rows).toHaveLength(2)
    expect((await state.submit(active.item.id, 1)).status).toBe(200)
    expect(at(state.rows, 0)).toMatchObject({ choice: null, respondedAt: expect.any(Date) })
  })

  it('recovers a legacy duplicate shown row without accepting a stale answer to the skip', async () => {
    const state = setupSession()
    const { item: second } = await (await state.submit(state.first.id, 1)).json()
    at(state.rows, 1).respondedAt = new Date()
    state.rows.push({ ...at(state.rows, 1), id: 'row-3', position: 3, respondedAt: null })
    expect((await state.submit(second.id, 2)).status).toBe(409)
    const { active } = await (await GET()).json()
    expect(active.item.id).not.toBe(second.id)
    expect(active.itemsAnswered).toBe(1)
    expect(state.rows).toHaveLength(4)
    // Repeated resume must not create another outstanding row.
    expect(await (await GET()).json()).toMatchObject({ active: { item: { id: active.item.id } } })
    expect(state.rows).toHaveLength(4)
    expect((await state.submit(active.item.id, 2)).status).toBe(200)
    expect(at(state.rows, 1)).toMatchObject({ choice: null, respondedAt: expect.any(Date) })
    expect(at(state.rows, 2).respondedAt).toBeNull()
    expect(state.rows).toHaveLength(5)
    expect(at(state.rows, 4)).toMatchObject({ position: 5, respondedAt: null })
  })

  it.each(['before-log-reload', 'before-next-insert'])('allows resume racing a submitted skip %s', async (timing) => {
    const state = setupSession()
    const resume = async () => {
      const response = await GET()
      expect(response.status).toBe(200)
    }
    if (timing === 'before-log-reload') state.afterRecord(resume)
    else state.beforeInsert(resume)
    const response = await state.submit(state.first.id, null)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.kind).toBe('next')
    expect(state.rows).toHaveLength(2)
    expect(at(state.rows, 1)).toMatchObject({ itemId: body.item.id, respondedAt: null })
    expect((await state.submit(body.item.id, 1)).status).toBe(200)
  })

  it('rejects a response that loses the outstanding-row update race', async () => {
    const state = setupSession()
    state.loseUpdate()
    expect((await state.submit(state.first.id, 1)).status).toBe(409)
    expect(state.responseUpdateWhere).toHaveBeenCalledWith(and(
      eq(assessmentResponses.id, 'row-1'),
      isNull(assessmentResponses.respondedAt),
    ))
    expect(db.insert).not.toHaveBeenCalled()
    expect(at(state.rows, 0).respondedAt).toBeNull()
  })

  it.each([false, true])('retains capped skip history and handles concurrent abandonment=%s on resume', async (abandon) => {
    const state = setupSession()
    let currentId = state.first.id
    const seen = new Set<string>()
    for (let position = 1; position <= 30; position++) {
      seen.add(currentId)
      const response = await state.submit(currentId, null)
      expect(response.status).toBe(200)
      const body = await response.json()
      if (position < 30) {
        expect(body.kind).toBe('next')
        expect(body.itemsAnswered).toBe(0)
        expect(seen.has(body.item.id)).toBe(false)
        currentId = body.item.id
      }
      else {
        expect(body).toMatchObject({ kind: 'stop', reason: 'capped', result: { meta: { itemsAnswered: 0, itemsSkipped: 30 } } })
        expect(state.session.result).toEqual(body.result)
      }
    }
    expect(state.rows).toHaveLength(30)
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      limit: async () => [state.session],
    } as never)
    const history = await getHistory()
    expect(history.status).toBe(200)
    const saved = await history.json()
    expect(saved.sessionId).toBe(state.session.id)
    expect(saved.responses).toHaveLength(30)
    expect(saved.responses.every((r: { choice: ResponseChoice }) => r.choice === null)).toBe(true)
    expect(saved.responses.map((r: { item: { id: string } }) => r.item.id)).toEqual([...seen])
    // A session interrupted before completion was cached must still resume as
    // stopped, and resume must finalize it so /result returns this session.
    state.session.completedAt = null
    state.session.result = null
    if (abandon) {
      state.abandonBeforeCompletion()
      expect(await (await GET()).json()).toEqual({ active: null })
      expect(state.sessionUpdateWhere).toHaveBeenLastCalledWith(and(
        eq(assessmentSessions.id, state.session.id),
        isNull(assessmentSessions.completedAt),
        isNull(assessmentSessions.abandonedAt),
      ))
      expect(state.session.abandonedAt).toEqual(expect.any(Date))
      expect(state.session.completedAt).toBeNull()
      expect(state.session.result).toBeNull()
      expect(await (await getResult()).json()).toEqual({ result: null })
      return
    }
    expect(await (await GET()).json()).toMatchObject({ active: { item: null, stopped: true, itemsAnswered: 0 } })
    expect(state.session.completedAt).toEqual(expect.any(Date))
    expect(state.session.result).toMatchObject({ meta: { itemsAnswered: 0, itemsSkipped: 30 } })
    const currentResult = await getResult()
    expect(currentResult.status).toBe(200)
    expect(await currentResult.json()).toMatchObject({ result: { meta: { itemsAnswered: 0, itemsSkipped: 30 } } })
    expect(await (await GET()).json()).toEqual({ active: null })
  })
  it('completes a session once when two resumes race, and tells both it stopped', async () => {
    const state = setupSession()
    await skipToLastItem(state)
    at(state.rows, 29).respondedAt = new Date()

    const bodies = await Promise.all([GET(), GET()].map(async response => (await response).json()))

    expect(state.completions).toHaveLength(1)
    expect(state.session.completedAt).toBe(at(state.completions, 0))
    for (const body of bodies) expect(body).toMatchObject({ active: { item: null, stopped: true } })
  })

  it('keeps the first completion when a resume finishes the session during the last response', async () => {
    const state = setupSession()
    const lastItemId = await skipToLastItem(state)
    state.afterRecord(async () => {
      await GET()
    })

    const response = await state.submit(lastItemId, null)

    expect(await response.json()).toMatchObject({ kind: 'stop', result: { meta: { itemsSkipped: 30 } } })
    expect(state.completions).toHaveLength(1)
    expect(state.session.completedAt).toBe(at(state.completions, 0))
  })
})

// Submits 29 skips, leaving the 30th and last item outstanding.
async function skipToLastItem(state: ReturnType<typeof setupSession>): Promise<string> {
  let itemId = state.first.id
  for (let position = 1; position < 30; position++) {
    itemId = (await (await state.submit(itemId, null)).json()).item.id
  }
  return itemId
}
