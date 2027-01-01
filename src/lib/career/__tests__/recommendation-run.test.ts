// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest'

// The real drizzle neon-http driver builds and maps the queries; only the
// HTTP client underneath it is replaced.
const client = vi.hoisted(() => ({
  query: vi.fn((sql: string, params: unknown[]) => ({ sql, params })),
  transaction: vi.fn(),
}))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/neon-http')
  return { db: drizzle({ client: client as never }) }
})

import { at } from '@/__tests__/at'
import { claimRecommendationRun } from '../recommendation-run'

const run = {
  userId: 'user-1',
  sessionId: '3f0f4a52-6a0e-4d55-9a38-0c6a2f5b7a11',
  interestsSnapshot: ['Robotics', 'say "hi", ok'],
  prompt: 'prompt',
  model: 'model',
  engineVersion: 'engine',
}

beforeEach(() => vi.clearAllMocks())

describe('claimRecommendationRun', () => {
  it('locks the user before inserting, in one transaction', async () => {
    client.transaction.mockResolvedValue([{ rowCount: 1, rows: [] }, { rowCount: 1, rows: [] }])

    const id = await claimRecommendationRun(run)

    expect(client.transaction).toHaveBeenCalledTimes(1)
    const [lock, insert] = at(client.transaction.mock.calls, 0)[0]
    expect(lock.sql).toContain('pg_advisory_xact_lock')
    expect(lock.params).toEqual(['recommendation_runs:user-1'])
    expect(insert.sql).toMatch(/INSERT INTO recommendation_runs[\s\S]*WHERE NOT EXISTS[\s\S]*interval '60 seconds'/)
    expect(insert.params).toEqual([
      id, 'user-1', run.sessionId, '{"Robotics","say \\"hi\\", ok"}', 'prompt', 'model', 'engine', 'user-1',
    ])
  })

  it('returns null when the insert finds a recent run', async () => {
    client.transaction.mockResolvedValue([{ rowCount: 1, rows: [] }, { rowCount: 0, rows: [] }])

    await expect(claimRecommendationRun(run)).resolves.toBeNull()
  })
})
