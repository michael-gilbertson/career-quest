import { eligibleItems, unseenItems } from './itemBank'
import { initialPosterior, updatePosterior } from './posterior'
import { buildResult, confidenceBand, rankRiasec } from './scoring'
import { detectInconsistency, ResponseRecord } from './inconsistency'
import { AssessmentResult, GradeBand, Item, Posterior, ResponseChoice, RIASEC_SCALES } from './types'

const CONTEST_THRESHOLD = 0.3
const TOP3_RANK_BONUS = 0.5
// A scale must have emerged above this mean to count as "in the top race".
// Prevents low-vs-low comparisons from dominating item selection early in the session.
const TOP_RACE_MEAN_FLOOR = 0.2

export function scoreItemForSelection(item: Item, p: Posterior): number {
  const ranked = rankRiasec(p)
  const top4 = new Set(ranked.slice(0, 4)) // top-3 + 4th-place "challenger"
  // Only scales with positive-enough means qualify for the race bonus.
  const inRace = (s: (typeof RIASEC_SCALES)[number]) =>
    top4.has(s) && p.riasec[s].mean >= TOP_RACE_MEAN_FLOOR
  let score = 0

  for (const [i, si] of RIASEC_SCALES.entries()) {
    for (const sj of RIASEC_SCALES.slice(i + 1)) {
      const meansClose = Math.abs(p.riasec[si].mean - p.riasec[sj].mean) < CONTEST_THRESHOLD
      const inTopRace = inRace(si) && inRace(sj)
      if (!meansClose && !inTopRace) continue
      const di = item.option1.loadings.riasec[si] - item.option2.loadings.riasec[si]
      const dj = item.option1.loadings.riasec[sj] - item.option2.loadings.riasec[sj]
      const sep = Math.abs(di - dj)
      score += sep + (inTopRace ? TOP3_RANK_BONUS : 0)
    }
  }

  const totalDiff = RIASEC_SCALES.reduce((sum, s) => sum
    + Math.abs(item.option1.loadings.riasec[s] - item.option2.loadings.riasec[s]), 0)
  if (totalDiff < 1) score -= 1

  return score
}

export function pickNextItem(
  bank: Item[], p: Posterior, seenIds: Set<string>, gradeBand: GradeBand | undefined,
): Item | null {
  const candidates = unseenItems(eligibleItems(bank, gradeBand), seenIds)
  if (candidates.length === 0) return null

  let best: Item | null = null
  let bestScore = -Infinity
  let bestDesGap = Infinity

  for (const it of candidates) {
    const s = scoreItemForSelection(it, p)
    const gap = Math.abs(it.option1.desirability - it.option2.desirability)
    if (s > bestScore || (s === bestScore && gap < bestDesGap)) {
      best = it
      bestScore = s
      bestDesGap = gap
    }
  }
  return best
}

export const FLOOR_ITEMS = 20
export const CAP_ITEMS = 30

const TOP3_SEPARATION_SD = 1.0

export function shouldStop(args: {
  posterior: Posterior
  itemsAnswered: number
  gradeBand: GradeBand | undefined
}): boolean {
  const { posterior: p, itemsAnswered, gradeBand } = args
  if (itemsAnswered >= CAP_ITEMS) return true
  if (itemsAnswered < FLOOR_ITEMS) return false

  const ranked = rankRiasec(p)
  const top3 = ranked.slice(0, 3)
  const [, , third, fourth] = ranked
  const top3MeanFloor = Math.min(...top3.map(s => p.riasec[s].mean))
  const pooledSd = Math.sqrt(
    (p.riasec[third].variance + p.riasec[fourth].variance) / 2,
  )
  if (top3MeanFloor - p.riasec[fourth].mean <= TOP3_SEPARATION_SD * pooledSd) return false

  for (const s of top3) {
    if (confidenceBand(p.riasec[s].variance) === 'low') return false
  }

  if (gradeBand !== 'middle') {
    const anyMediumOrBetter = (['ACH', 'IND', 'REC', 'REL', 'SUP', 'WC'] as const)
      .some(s => confidenceBand(p.workValues[s].variance) !== 'low')
    if (!anyMediumOrBetter) return false
  }

  return true
}

export function pickWithCoveragePhase(
  bank: Item[], p: Posterior, seenIds: Set<string>,
  gradeBand: GradeBand | undefined, touchedScales: Set<string>,
): Item | null {
  const allTouched = RIASEC_SCALES.every(s => touchedScales.has(s))
  if (allTouched) return pickNextItem(bank, p, seenIds, gradeBand)

  const untouched = RIASEC_SCALES.filter(s => !touchedScales.has(s))
  const restricted = bank.filter(it =>
    untouched.some(s =>
      it.option1.loadings.riasec[s] >= 2 || it.option2.loadings.riasec[s] >= 2),
  )
  const fromRestricted = pickNextItem(restricted, p, seenIds, gradeBand)
  return fromRestricted ?? pickNextItem(bank, p, seenIds, gradeBand)
}

export type Session = {
  posterior: Posterior
  responses: ResponseRecord[]
  touchedScales: Set<string>
  seenItemIds: Set<string>
  gradeBand?: GradeBand
  requestedFirstItemId?: string
}

export function startSession(opts: {
  bank: Item[]
  gradeBand?: GradeBand
  firstItemId?: string
}): Session {
  return {
    posterior: initialPosterior({ gradeBand: opts.gradeBand }),
    responses: [],
    touchedScales: new Set(),
    seenItemIds: new Set(),
    gradeBand: opts.gradeBand,
    requestedFirstItemId: opts.firstItemId,
  }
}

export type StopReason = 'converged' | 'capped' | 'exhausted'

export type AdvanceOutput =
  | { kind: 'next', session: Session, nextItem: Item }
  | { kind: 'stop', session: Session, reason: StopReason }

export function advance(args: {
  session: Session
  bank: Item[]
  shownItem: Item
  choice: ResponseChoice
  responseMs?: number
}): AdvanceOutput {
  const { session, bank, shownItem, choice, responseMs } = args
  const nextPosterior = updatePosterior(session.posterior, shownItem, choice)
  const responses = [...session.responses, {
    item: shownItem, choice, position: session.responses.length + 1, responseMs,
  } as ResponseRecord]
  const seenItemIds = new Set(session.seenItemIds)
  seenItemIds.add(shownItem.id)
  const touchedScales = new Set(session.touchedScales)
  for (const opt of [shownItem.option1, shownItem.option2]) {
    for (const s of RIASEC_SCALES) {
      if (opt.loadings.riasec[s] >= 2) touchedScales.add(s)
    }
  }
  const updated: Session = { ...session, posterior: nextPosterior, responses, seenItemIds, touchedScales }

  if (responses.length >= CAP_ITEMS) {
    return { kind: 'stop', session: updated, reason: 'capped' }
  }
  if (shouldStop({ posterior: nextPosterior, itemsAnswered: responses.length, gradeBand: session.gradeBand })) {
    return { kind: 'stop', session: updated, reason: 'converged' }
  }
  const next = pickWithCoveragePhase(bank, nextPosterior, seenItemIds, session.gradeBand, touchedScales)
  if (next === null) return { kind: 'stop', session: updated, reason: 'exhausted' }
  return { kind: 'next', session: updated, nextItem: next }
}

export function chooseFirstItem(bank: Item[], session: Session): Item {
  if (session.requestedFirstItemId) {
    const found = bank.find(it => it.id === session.requestedFirstItemId)
    if (found) return found
  }
  const first = bank.find(it => it.dimensionContrast === 'opposite') ?? bank[0]
  if (!first) throw new Error('The item bank is empty')
  return first
}

export function finalize(session: Session): AssessmentResult {
  const itemsAnswered = session.responses.filter(r => r.choice !== null).length
  const itemsSkipped = session.responses.length - itemsAnswered
  const inconsistency = detectInconsistency(session.posterior, session.responses)
  return buildResult({
    posterior: session.posterior, itemsAnswered, itemsSkipped,
    inconsistencyFlag: inconsistency, gradeBand: session.gradeBand,
  })
}
