import * as fc from 'fast-check'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth/identity', () => ({ getOrCreateUserId: vi.fn() }))
vi.mock('@/db', () => ({ db: { select: vi.fn(), update: vi.fn(), insert: vi.fn() } }))

import { GET } from '@/app/api/assessment/session/route'
import { CAP_ITEMS, eligibleItems, finalize, type GradeBand, type ResponseChoice } from '@/lib/assessment'
import { items } from '@/app/_data/items'
import { rebuildSessionFromLog } from '@/lib/assessment/serverSession'
import { at } from '@/__tests__/at'
import { setupSession } from './assessment-harness'

type Step =
  | { kind: 'submit', choice: ResponseChoice }
  | { kind: 'resume' }
  | { kind: 'resubmit', index: number, choice: ResponseChoice }

const choice = fc.constantFrom<ResponseChoice[]>(1, 2, null)
const step = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constant('submit' as const), choice }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('resume' as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('resubmit' as const), index: fc.nat(CAP_ITEMS), choice }) },
)
const steps = fc.array(step, { maxLength: 50, size: 'max' })
const gradeBand = fc.constantFrom<(GradeBand | null)[]>(null, 'middle', 'early-hs', 'late-hs', 'college')

async function play(band: GradeBand | null, sequence: Step[]) {
  const state = setupSession(band)
  const log: { itemId: string, choice: ResponseChoice }[] = []
  const eligible = eligibleItems(items, band ?? undefined).map(item => item.id)
  let current: string | null = state.first.id

  const submitted = () => state.rows.filter(r => r.respondedAt !== null).map(r => ({ itemId: r.itemId, choice: r.choice }))
  const answered = () => log.filter(entry => entry.choice !== null).length

  for (const next of sequence) {
    if (next.kind === 'submit' && current !== null) {
      const response = await state.submit(current, next.choice)
      expect(response.status).toBe(200)
      log.push({ itemId: current, choice: next.choice })
      const body = await response.json()
      if (body.kind === 'stop') {
        current = null
        expect(body.result.meta).toMatchObject({ itemsAnswered: answered(), itemsSkipped: log.length - answered() })
        expect(state.session.result).toEqual(body.result)
      }
      else {
        expect(body.itemsAnswered).toBe(answered())
        expect(log.map(entry => entry.itemId)).not.toContain(body.item.id)
        expect(eligible).toContain(body.item.id)
        current = body.item.id
      }
    }
    if (next.kind === 'resume') {
      const { active } = await (await GET()).json()
      if (current === null) expect(active).toBeNull()
      else expect(active).toMatchObject({ item: { id: current }, itemsAnswered: answered(), gradeBand: band })
    }
    if (next.kind === 'resubmit' && log.length > 0) {
      const earlier = at(log, next.index % log.length)
      const before = structuredClone(state.session)
      const response = await state.submit(earlier.itemId, next.choice)
      if (current !== null) expect(response.status).toBe(409)
      expect(state.session).toEqual(before)
    }
    expect(submitted()).toEqual(log)
  }
  return state
}

const limits = { numRuns: 40, plugins: [fc.interruptAfterTimeLimit(10_000, { failOnInterrupt: true })] }

describe('assessment flow properties', () => {
  beforeEach(() => vi.resetAllMocks())

  it('keeps every answer and skip, in order, through any sequence of submits and resumes', async () => {
    await fc.assert(fc.asyncProperty(gradeBand, steps, async (band, sequence) => {
      await play(band, sequence)
    }), limits)
  }, 30_000)

  it('replays a stored log to the same state every time', async () => {
    await fc.assert(fc.asyncProperty(gradeBand, steps, async (band, sequence) => {
      const state = await play(band, sequence)
      const replay = () => rebuildSessionFromLog({ gradeBand: band ?? undefined, responses: state.rows })
      const first = replay()
      expect(replay()).toEqual(first)
      expect(first.session.posterior).toEqual(state.session.posterior)
      expect(first.lastAdvance?.kind === 'stop').toBe(state.session.completedAt !== null)
      if (state.session.completedAt) {
        const result = finalize(first.session)
        expect(state.session.result).toEqual({ ...result, meta: { ...result.meta, completedAt: expect.any(String) } })
      }
    }), limits)
  }, 30_000)
})
