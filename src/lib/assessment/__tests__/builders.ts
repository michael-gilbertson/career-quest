import { Item, Option } from '../types'

export function opt(id: string, riasec: Partial<Record<'R' | 'I' | 'A' | 'S' | 'E' | 'C', number>>, desirability = 3): Option {
  return {
    id, text: id, imageUrl: '', prompt: '', desirability,
    loadings: {
      riasec: { R: 0, I: 0, A: 0, S: 0, E: 0, C: 0, ...riasec },
      workValues: { ACH: 0, IND: 0, REC: 0, REL: 0, SUP: 0, WC: 0 },
      workContext: { structureVariety: 0, indoorOutdoor: 0, soloTeam: 0 },
    },
  }
}

export function item(id: string, l1: Partial<Record<'R' | 'I' | 'A' | 'S' | 'E' | 'C', number>>, l2: Partial<Record<'R' | 'I' | 'A' | 'S' | 'E' | 'C', number>>, des1 = 3, des2 = 3): Item {
  return {
    id,
    option1: opt(`${id}-1`, l1, des1),
    option2: opt(`${id}-2`, l2, des2),
    dimensionContrast: 'mixed',
    primaryScales: [],
  }
}
