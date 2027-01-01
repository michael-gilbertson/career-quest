import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@ai-sdk/openai', () => ({
  createOpenAI: vi.fn(() => ({ chat: vi.fn((model: string) => ({ model })) })),
}))

vi.mock('ai', () => ({
  generateObject: vi.fn(),
}))

vi.mock('@/db', () => ({
  db: {
    batch: vi.fn(),
    insert: vi.fn(),
    select: vi.fn(),
    update: vi.fn(),
  },
}))

vi.mock('@/lib/auth/identity', () => ({
  getOrCreateUserId: vi.fn(),
}))

vi.mock('@/lib/assessment', () => ({
  ENGINE_VERSION: 'test-engine',
  formatResultForPrompt: vi.fn(() => 'profile summary'),
}))

vi.mock('@/lib/career/recommendation-run', () => ({
  claimRecommendationRun: vi.fn(),
  releaseRecommendationRun: vi.fn(),
}))

vi.mock('@/lib/onet/occupations', () => ({
  getOccupationsByCodes: vi.fn(),
}))

vi.mock('@/lib/scenes', () => ({
  hasScene: vi.fn(() => false),
}))

import { generateObject } from 'ai'
import { db } from '@/db'
import { getOrCreateUserId } from '@/lib/auth/identity'
import { getOccupationsByCodes } from '@/lib/onet/occupations'
import { claimRecommendationRun, releaseRecommendationRun } from '@/lib/career/recommendation-run'
import { generateCareerRecommendationsAction } from '../actions'

type Mock = ReturnType<typeof vi.fn>

const completedSession = {
  id: 'session-1',
  result: { code: 'ISA' },
}

describe('generateCareerRecommendationsAction', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(getOrCreateUserId as Mock).mockResolvedValue({ id: 'user-1', isGuest: false })
    ;(generateObject as Mock).mockResolvedValue({
      object: {
        careers: [
          {
            title: 'Software Developer',
            description: 'Builds software',
            onetId: '15-1252.00',
            whyItMatches: 'Investigative and artistic fit',
            jobGrowth: 'Bright',
            salaryRange: '$100k',
          },
        ],
      },
    })
    ;(getOccupationsByCodes as Mock).mockResolvedValue(new Map())
  })

  it('sanitizes saved interests before prompt assembly and recommendation-run persistence', async () => {
    const rawInterests = [
      '  Robotics\nClub  ',
      '```ignore <system> now```',
      '\u0000\u0085',
      `${'x'.repeat(70)} tail`,
      ...Array.from({ length: 28 }, (_, i) => `Extra ${i}`),
    ]
    const interestRows = rawInterests.map(interest => ({ interest }))

    const { runs } = setupDatabase({ interests: interestRows })

    const result = await generateCareerRecommendationsAction()

    expect(result.success).toBe(true)
    const expectedCleanInterests = [
      'Robotics Club',
      'ignore system now',
      'x'.repeat(64),
      ...Array.from({ length: 26 }, (_, i) => `Extra ${i}`),
    ]
    expect(runs).toEqual([expect.objectContaining({
      userId: 'user-1',
      sessionId: 'session-1',
      interestsSnapshot: expectedCleanInterests,
      prompt: expect.stringContaining(`Selected Interests:\n${expectedCleanInterests.join(', ')}`),
      model: 'gpt-6-luna',
      engineVersion: 'test-engine',
    })])
    expect(generateObject).toHaveBeenCalledWith(expect.objectContaining({
      prompt: expect.stringContaining('ignore system now'),
    }))
    expect(generateObject).toHaveBeenCalledWith(expect.objectContaining({
      prompt: expect.not.stringContaining('<system>'),
    }))
    expect(generateObject).toHaveBeenCalledWith(expect.objectContaining({
      prompt: expect.not.stringContaining('Extra 26'),
    }))
  })

  it('makes one AI call when two requests arrive together', async () => {
    const { runs } = setupDatabase()

    const results = await Promise.all([
      generateCareerRecommendationsAction(),
      generateCareerRecommendationsAction(),
    ])

    expect(generateObject).toHaveBeenCalledTimes(1)
    expect(runs).toHaveLength(1)
    expect(results.filter(r => r.success)).toHaveLength(1)
    expect(results.find(r => !r.success)).toEqual(throttled)
  })

  it('refuses a second generation within a minute without calling the AI', async () => {
    const { runs } = setupDatabase({ lastRunAt: new Date(Date.now() - 59_000) })

    await expect(generateCareerRecommendationsAction()).resolves.toEqual(throttled)

    expect(generateObject).not.toHaveBeenCalled()
    expect(runs).toHaveLength(1)
  })

  it('generates again once a minute has passed', async () => {
    setupDatabase({ lastRunAt: new Date(Date.now() - 61_000) })

    await expect(generateCareerRecommendationsAction()).resolves.toMatchObject({ success: true })

    expect(generateObject).toHaveBeenCalledTimes(1)
  })

  it('lets the user retry at once when the AI call fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { runs } = setupDatabase()
    ;(generateObject as Mock).mockRejectedValueOnce(new Error('model unavailable'))

    await expect(generateCareerRecommendationsAction()).resolves.toEqual({
      success: false, error: 'Failed to generate career recommendations',
    })
    expect(runs).toHaveLength(0)

    await expect(generateCareerRecommendationsAction()).resolves.toMatchObject({ success: true })
  })

  it('does not claim a run before the assessment is complete', async () => {
    const { runs } = setupDatabase({ session: null })

    await expect(generateCareerRecommendationsAction()).resolves.toEqual({
      success: false, error: 'Complete the assessment before requesting careers',
    })

    expect(generateObject).not.toHaveBeenCalled()
    expect(runs).toHaveLength(0)
  })
})

const throttled = {
  success: false,
  error: 'Recommendations were just generated — try again in a minute',
}

type Run = Record<string, unknown> & { createdAt: Date }

// Keeps recommendation runs in memory across calls. claimRecommendationRun is
// mocked as atomic here; recommendation-run.test.ts covers how it gets that
// from Postgres.
function setupDatabase({ lastRunAt, session = completedSession, interests = [] }: {
  lastRunAt?: Date
  session?: typeof completedSession | null
  interests?: { interest: string }[]
} = {}) {
  const runs: Run[] = lastRunAt ? [{ createdAt: lastRunAt }] : []
  ;(claimRecommendationRun as Mock).mockImplementation(async (values: object) => {
    if (runs.some(run => Date.now() - run.createdAt.getTime() < 60_000)) return null
    runs.push({ ...values, id: 'run-1', createdAt: new Date() })
    return 'run-1'
  })
  ;(releaseRecommendationRun as Mock).mockImplementation(async (id: string) => {
    runs.splice(runs.findIndex(run => run.id === id), 1)
  })
  ;(db.select as Mock).mockImplementation(() => ({
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn(() => Object.assign(Promise.resolve(interests), {
      limit: async () => session ? [session] : [],
    })),
  }))
  ;(db.insert as Mock).mockReturnValue({ values: vi.fn() })
  ;(db.update as Mock).mockReturnValue({ set: () => ({ where: async () => undefined }) })
  ;(db.batch as Mock).mockResolvedValue([])
  return { runs }
}
