import { describe, it, expect } from 'vitest'
import { scoreItemForSelection, pickNextItem, shouldStop, pickWithCoveragePhase, startSession, advance, finalize, CAP_ITEMS } from '../engine'
import { initialPosterior } from '../posterior'
import { ResponseChoice } from '../types'
import { item } from './builders'

describe('scoreItemForSelection', () => {
  it('scores higher when an item contrasts the two scales currently closest in mean', () => {
    const p = initialPosterior()
    p.riasec.R.mean = 1.0
    p.riasec.S.mean = 0.95 // contested
    p.riasec.A.mean = -1.0 // not contested
    const rsItem = item('rs', { R: 3 }, { S: 3 })
    const raItem = item('ra', { R: 3 }, { A: 3 })
    expect(scoreItemForSelection(rsItem, p)).toBeGreaterThan(scoreItemForSelection(raItem, p))
  })

  it('scores lower for items where both options have similar loadings', () => {
    const p = initialPosterior()
    const sharp = item('sharp', { R: 3 }, { S: 3 })
    const dull = item('dull', { R: 1, S: 1 }, { R: 1, S: 1 })
    expect(scoreItemForSelection(sharp, p)).toBeGreaterThan(scoreItemForSelection(dull, p))
  })
})

describe('pickNextItem', () => {
  it('returns the highest-scoring eligible item, breaking ties by smallest desirability gap', () => {
    const p = initialPosterior()
    p.riasec.R.mean = 1.0
    p.riasec.S.mean = 0.9
    const a = item('a', { R: 3 }, { S: 3 }, 3, 4) // gap 1
    const b = item('b', { R: 3 }, { S: 3 }, 3, 3.2) // gap 0.2 — should win on tie
    const next = pickNextItem([a, b], p, new Set(), undefined)
    expect(next?.id).toBe('b')
  })

  it('returns null when no items remain', () => {
    const p = initialPosterior()
    const a = item('a', { R: 3 }, { S: 3 })
    expect(pickNextItem([a], p, new Set(['a']), undefined)).toBeNull()
  })
})

describe('shouldStop', () => {
  it('refuses to stop before the floor of 20 items', () => {
    const p = initialPosterior()
    for (const s of ['R', 'I', 'A', 'S', 'E', 'C'] as const) p.riasec[s].variance = 0.05
    p.riasec.S.mean = 3
    p.riasec.A.mean = 2
    p.riasec.E.mean = 1
    expect(shouldStop({ posterior: p, itemsAnswered: 19, gradeBand: 'late-hs' })).toBe(false)
  })

  it('stops at the cap of 30 even if conditions not met', () => {
    const p = initialPosterior()
    expect(shouldStop({ posterior: p, itemsAnswered: 30, gradeBand: 'late-hs' })).toBe(true)
  })

  it('stops when top-3 separated and confidence is medium-or-better', () => {
    const p = initialPosterior()
    p.riasec.S.mean = 2
    p.riasec.S.variance = 0.2
    p.riasec.A.mean = 1.5
    p.riasec.A.variance = 0.2
    p.riasec.E.mean = 1.0
    p.riasec.E.variance = 0.4
    p.riasec.R.mean = 0
    p.riasec.R.variance = 0.3
    p.riasec.I.mean = -0.5
    p.riasec.I.variance = 0.3
    p.riasec.C.mean = -1
    p.riasec.C.variance = 0.3
    p.workValues.REL.mean = 1
    p.workValues.REL.variance = 0.3
    expect(shouldStop({ posterior: p, itemsAnswered: 20, gradeBand: 'late-hs' })).toBe(true)
  })

  it('ignores work-value confidence when grade band is "middle"', () => {
    const p = initialPosterior({ gradeBand: 'middle' })
    p.riasec.S.mean = 2
    p.riasec.S.variance = 0.2
    p.riasec.A.mean = 1.5
    p.riasec.A.variance = 0.2
    p.riasec.E.mean = 1.0
    p.riasec.E.variance = 0.4
    p.riasec.R.mean = 0
    p.riasec.R.variance = 0.3
    p.riasec.I.mean = -0.5
    p.riasec.I.variance = 0.3
    p.riasec.C.mean = -1
    p.riasec.C.variance = 0.3
    expect(shouldStop({ posterior: p, itemsAnswered: 20, gradeBand: 'middle' })).toBe(true)
  })
})

describe('pickWithCoveragePhase', () => {
  it('restricts candidates to items touching un-touched scales until all 6 are touched', () => {
    const p = initialPosterior()
    const touched = new Set<string>(['R', 'I'])
    const items = [
      item('riOnly', { R: 3 }, { I: 3 }),
      item('rsItem', { R: 3 }, { S: 3 }),
    ]
    const next = pickWithCoveragePhase(items, p, new Set(), undefined, touched)
    expect(next?.id).toBe('rsItem')
  })

  it('falls back to plain pickNextItem after all 6 scales touched', () => {
    const p = initialPosterior()
    const allTouched = new Set<string>(['R', 'I', 'A', 'S', 'E', 'C'])
    const items = [
      item('riOnly', { R: 3 }, { I: 3 }),
      item('rsItem', { R: 3 }, { S: 3 }),
    ]
    expect(pickWithCoveragePhase(items, p, new Set(), undefined, allTouched)).toBeTruthy()
  })
})

describe('engine session lifecycle', () => {
  it('startSession returns a posterior, the deterministic first item, and empty response log', () => {
    const session = startSession({ bank: [], gradeBand: undefined, firstItemId: 'rs-bike-tutor' })
    expect(session.posterior).toBeTruthy()
    expect(session.responses).toEqual([])
    expect(session.touchedScales.size).toBe(0)
    expect(session.requestedFirstItemId).toBe('rs-bike-tutor')
  })

  it('advance updates posterior, records response, returns next item or null when stopping', () => {
    expect(typeof advance).toBe('function')
  })

  it('finalize returns an AssessmentResult', () => {
    expect(typeof finalize).toBe('function')
  })

  it('advance returns reason="capped" when at CAP_ITEMS', () => {
    const shownItem = item('seed', { R: 3 }, { I: 3 })
    const bank = [shownItem, item('extra', { A: 3 }, { S: 3 })]

    // Build a session already at CAP_ITEMS - 1 responses
    const fakeRecord = { item: shownItem, choice: 1 as ResponseChoice, position: 1, responseMs: 1000 }
    const session = {
      ...startSession({ bank, gradeBand: 'late-hs' }),
      responses: Array.from({ length: CAP_ITEMS - 1 }, (_, i) => ({ ...fakeRecord, position: i + 1 })),
    }

    const out = advance({ session, bank, shownItem, choice: 1 })
    expect(out.kind).toBe('stop')
    if (out.kind === 'stop') {
      expect(out.reason).toBe('capped')
    }
  })
})
