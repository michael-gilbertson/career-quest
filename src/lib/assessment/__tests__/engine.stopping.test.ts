import { describe, it, expect } from 'vitest'
import { advance, finalize, FLOOR_ITEMS, shouldStop, startSession } from '../engine'
import { initialPosterior } from '../posterior'
import { GradeBand, Posterior, ResponseChoice, RIASEC_SCALES } from '../types'
import { item } from './builders'
import { at } from '@/__tests__/at'

function converged(): Posterior {
  const p = initialPosterior()
  const means = { S: 2, A: 1.5, E: 1, R: 0, I: -0.5, C: -1 }
  for (const s of RIASEC_SCALES) p.riasec[s] = { mean: means[s], variance: 0.3 }
  p.workValues.REL.variance = 0.3
  return p
}

function stops(p: Posterior, itemsAnswered = FLOOR_ITEMS, gradeBand?: GradeBand) {
  return shouldStop({ posterior: p, itemsAnswered, gradeBand })
}

describe('shouldStop conditions', () => {
  it('stops a converged posterior at the floor and not one item earlier', () => {
    expect(stops(converged(), FLOOR_ITEMS)).toBe(true)
    expect(stops(converged(), FLOOR_ITEMS - 1)).toBe(false)
  })

  it('continues while third and fourth place are less than one deviation apart', () => {
    const p = converged()
    p.riasec.R.mean = 0.6
    expect(stops(p)).toBe(false)
  })

  it('continues when third and fourth place are exactly one deviation apart', () => {
    const p = converged()
    p.riasec.E = { mean: 0.5, variance: 0.25 }
    p.riasec.R = { mean: 0, variance: 0.25 }
    expect(stops(p)).toBe(false)
  })

  it.each(['S', 'A', 'E'] as const)('continues while leading scale %s has low confidence', (scale) => {
    const p = converged()
    p.riasec[scale].variance = 0.6
    expect(stops(p)).toBe(false)
  })

  it('continues while every work value has low confidence, except for middle school', () => {
    const p = converged()
    p.workValues.REL.variance = 0.5
    expect(stops(p)).toBe(false)
    expect(stops(p, FLOOR_ITEMS, 'college')).toBe(false)
    expect(stops(p, FLOOR_ITEMS, 'middle')).toBe(true)
  })
})

describe('advance', () => {
  const neutral = item('neutral', {}, {})
  const other = item('other', { R: 3 }, { S: 3 })

  function sessionWith(answered: number) {
    const bank = [neutral, other]
    return {
      ...startSession({ bank }),
      posterior: converged(),
      responses: Array.from({ length: answered }, (_, i) => ({ item: neutral, choice: 1 as ResponseChoice, position: i + 1 })),
    }
  }

  it('reports converged on the answer that reaches the floor', () => {
    const bank = [neutral, other]
    const before = advance({ session: sessionWith(FLOOR_ITEMS - 2), bank, shownItem: neutral, choice: 1 })
    expect(before).toMatchObject({ kind: 'next', nextItem: { id: 'other' } })
    const at = advance({ session: sessionWith(FLOOR_ITEMS - 1), bank, shownItem: neutral, choice: 1 })
    expect(at).toMatchObject({ kind: 'stop', reason: 'converged', session: { responses: { length: FLOOR_ITEMS } } })
  })

  it('reports exhausted when the bank has no unseen item', () => {
    const out = advance({ session: startSession({ bank: [other] }), bank: [other], shownItem: other, choice: 2 })
    expect(out).toMatchObject({ kind: 'stop', reason: 'exhausted', session: { responses: { length: 1 } } })
  })

  it('marks scales loaded 2 or more on either option as touched', () => {
    const shown = item('shown', { R: 2, I: 1 }, { S: 3, A: 1 })
    const { session } = advance({ session: startSession({ bank: [shown] }), bank: [shown], shownItem: shown, choice: 1 })
    expect([...session.touchedScales].sort()).toEqual(['R', 'S'])
  })
})

describe('finalize', () => {
  it('counts answers and skips separately', () => {
    const bank = [item('a', { R: 3 }, { S: 3 })]
    let session = startSession({ bank })
    for (const choice of [1, null, 2] as ResponseChoice[]) {
      session = advance({ session, bank, shownItem: at(bank, 0), choice }).session
    }
    expect(finalize(session).meta).toMatchObject({ itemsAnswered: 2, itemsSkipped: 1 })
  })
})
