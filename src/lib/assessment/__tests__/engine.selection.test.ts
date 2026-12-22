import { describe, it, expect } from 'vitest'
import { chooseFirstItem, pickNextItem, pickWithCoveragePhase, scoreItemForSelection, startSession } from '../engine'
import { initialPosterior } from '../posterior'
import { Posterior, RIASEC_SCALES, RiasecScale } from '../types'
import { item } from './builders'

function withMeans(means: Partial<Record<RiasecScale, number>>): Posterior {
  const p = initialPosterior()
  for (const s of RIASEC_SCALES) p.riasec[s].mean = means[s] ?? 0
  return p
}

const rs = item('rs', { R: 3 }, { S: 3 })

describe('scoreItemForSelection exact scores', () => {
  it('adds the loading separation of every pair of scales with close means', () => {
    // R-S separates by 6; R and S each separate by 3 from the four other scales.
    expect(scoreItemForSelection(rs, withMeans({}))).toBe(30)
  })

  it('subtracts loadings that both options share', () => {
    const shared = item('shared', { R: 3, S: 1 }, { R: 1, S: 2 })
    expect(scoreItemForSelection(shared, withMeans({}))).toBe(15)
  })

  it('adds the race bonus for leading scales that are far apart', () => {
    expect(scoreItemForSelection(rs, withMeans({ R: 1, S: 0.5 }))).toBe(6.5)
  })

  it('does not treat means exactly 0.3 apart as close', () => {
    expect(scoreItemForSelection(rs, withMeans({ R: 0.3 }))).toBe(12)
  })

  it.each([[0.2, 18.5], [0.19, 12]])('admits a scale with mean %s to the race only from the 0.2 floor', (mean, score) => {
    expect(scoreItemForSelection(rs, withMeans({ R: 1, S: mean }))).toBe(score)
  })

  it('leaves the fifth-ranked scale out of the race even above the floor', () => {
    const re = item('re', { R: 3 }, { E: 3 })
    const p = withMeans({ R: 2, I: 1.5, A: 1, S: 0.6, E: 0.25, C: -1 })
    expect(scoreItemForSelection(re, p)).toBe(12)
  })

  it('penalizes items whose options barely differ', () => {
    expect(scoreItemForSelection(item('same', { R: 1, S: 1 }, { R: 1, S: 1 }), withMeans({}))).toBe(-1)
    expect(scoreItemForSelection(item('one', { R: 1 }, {}), withMeans({}))).toBe(5)
  })
})

describe('pickNextItem ordering', () => {
  const p = withMeans({})

  it('prefers a higher score over a smaller desirability gap', () => {
    const sharp = item('sharp', { R: 3 }, { S: 3 }, 1, 5)
    const dull = item('dull', { R: 1 }, { S: 1 }, 3, 3)
    expect(pickNextItem([sharp, dull], p, new Set(), undefined)?.id).toBe('sharp')
  })

  it('compares the desirability gap, not the total', () => {
    const uneven = item('uneven', { R: 3 }, { S: 3 }, 1, 2)
    const even = item('even', { R: 3 }, { S: 3 }, 5, 5)
    expect(pickNextItem([uneven, even], p, new Set(), undefined)?.id).toBe('even')
    expect(pickNextItem([even, uneven], p, new Set(), undefined)?.id).toBe('even')
  })

  it('keeps bank order on a full tie, so replay picks the same item', () => {
    const first = item('first', { R: 3 }, { S: 3 })
    const second = item('second', { R: 3 }, { S: 3 })
    expect(pickNextItem([first, second], p, new Set(), undefined)?.id).toBe('first')
  })

  it('never offers an item above the grade band', () => {
    const older = { ...rs, id: 'older', minGradeBand: 'college' as const }
    expect(pickNextItem([older], p, new Set(), 'middle')).toBeNull()
    expect(pickNextItem([older], p, new Set(), 'college')?.id).toBe('older')
  })
})

describe('pickWithCoveragePhase coverage', () => {
  const p = withMeans({})
  const touched = new Set(['R', 'I', 'A', 'E', 'C'])
  const sharp = item('sharp', { R: 3 }, { I: 3 })

  it.each([
    item('first-option', { S: 2 }, {}),
    item('second-option', {}, { S: 2 }),
  ])('counts a loading of 2 on either option as covering a scale ($id)', (covering) => {
    expect(pickWithCoveragePhase([sharp, covering], p, new Set(), undefined, touched)?.id).toBe(covering.id)
  })

  it('does not count a loading of 1 as covering a scale', () => {
    const weak = item('weak', { S: 1 }, { S: 1 })
    expect(pickWithCoveragePhase([weak, sharp], p, new Set(), undefined, touched)?.id).toBe('sharp')
  })

  it('falls back to the whole bank when no unseen item covers the missing scale', () => {
    expect(pickWithCoveragePhase([sharp, rs], p, new Set(['rs']), undefined, touched)?.id).toBe('sharp')
  })
})

describe('chooseFirstItem', () => {
  const mixed = item('mixed', { R: 3 }, { I: 3 })
  const opposite = { ...rs, dimensionContrast: 'opposite' as const }
  const bank = [mixed, opposite]

  it('starts with the first opposite-contrast item', () => {
    expect(chooseFirstItem(bank, startSession({ bank })).id).toBe('rs')
  })

  it('starts with the first item when none is opposite-contrast', () => {
    expect(chooseFirstItem([mixed], startSession({ bank })).id).toBe('mixed')
  })

  it('honors a requested first item, and ignores one that is not in the bank', () => {
    expect(chooseFirstItem(bank, startSession({ bank, firstItemId: 'mixed' })).id).toBe('mixed')
    expect(chooseFirstItem(bank, startSession({ bank, firstItemId: 'retired' })).id).toBe('rs')
  })
})
