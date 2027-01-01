// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/db'
import { claimRecommendationRun } from '@/lib/career/recommendation-run'
import { getOccupationsByCodes } from '@/lib/onet/occupations'

// The real AI SDK and app entry points are exercised; only their external
// effects are replaced. No credentials, network, or database are needed.
vi.mock('@/db', () => ({ db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), batch: vi.fn() } }))
vi.mock('@/lib/career/recommendation-run', () => ({
  claimRecommendationRun: vi.fn(async () => 'run-1'),
  releaseRecommendationRun: vi.fn(),
}))
vi.mock('@/lib/auth/identity', () => ({
  getOrCreateUserId: vi.fn(async () => ({ id: 'contract-user', isGuest: false })),
}))
vi.mock('@/lib/assessment', () => ({
  ENGINE_VERSION: 'test-engine',
  formatResultForPrompt: vi.fn(() => 'Investigative profile'),
}))
vi.mock('@/lib/onet/occupations', () => ({ getOccupationsByCodes: vi.fn() }))
vi.mock('@/lib/scenes', () => ({ hasScene: vi.fn(() => false) }))

type Mock = ReturnType<typeof vi.fn>
const model = 'gpt-6-luna'
const career = {
  title: 'Software Developer',
  description: 'Builds software.',
  onetId: '15-1252.00',
  whyItMatches: 'Investigative fit.',
  jobGrowth: '—',
  salaryRange: '—',
}
const occupation = {
  code: career.onetId, slug: 'software-developers', title: 'Software Developers',
  shortTitle: 'Software Developer', description: null, shortDescription: null,
  jobZone: 4, brightOutlook: true, riasecPrimary: 'I', riasecAll: ['I'],
  salaryAnnualMedian: 100_000, salaryHourlyMedian: null, outlookCategory: 'Bright',
}
const usage = { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 }
const endpoint = 'https://api.openai.com/v1/chat/completions'

function selectWithLimit<T>(rows: T[]) {
  return {
    from: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(), limit: vi.fn().mockResolvedValue(rows),
  }
}

function providerResponse(response: Response) {
  // Fail closed on *any* unexpected fetch, including a change of endpoint.
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(String(url)).toBe(endpoint)
    expect(init?.method).toBe('POST')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer offline-test-key')
    return response
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

function requestBody(fetch: ReturnType<typeof providerResponse>) {
  expect(fetch).toHaveBeenCalledTimes(1)
  return JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))
}

describe('Career Quest OpenAI HTTP contracts', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('OPENAI_API_KEY', 'offline-test-key')
    vi.stubEnv('DATABASE_URL', 'postgresql://offline:offline@invalid.invalid/offline')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('generates schema-constrained recommendations and persists the model and catalog result', async () => {
    const fetch = providerResponse(Response.json({
      id: 'completion-1', object: 'chat.completion', created: 1, model,
      choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify({ careers: [career] }) }, finish_reason: 'stop' }],
      usage,
    }))
    ;(db.select as Mock)
      .mockReturnValueOnce(selectWithLimit([{ id: 'session-1', result: { code: 'ISA' } }]))
      .mockReturnValueOnce({ from: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(), orderBy: vi.fn().mockResolvedValue([{ interest: 'Robotics' }]) })
    ;(getOccupationsByCodes as Mock).mockResolvedValue(new Map([[career.onetId, occupation]]))
    ;(db.update as Mock).mockReturnValue({ set: vi.fn().mockReturnThis(), where: vi.fn() })
    const recommendationValues = vi.fn()
    ;(db.insert as Mock).mockReturnValueOnce({ values: recommendationValues })

    const { generateCareerRecommendationsAction } = await import('@/app/discover/matches/actions')
    const result = await generateCareerRecommendationsAction()
    const body = requestBody(fetch)
    expect(body).toMatchObject({ model, reasoning_effort: 'none', response_format: { type: 'json_schema', json_schema: { strict: true } } })
    expect(body.tools).toBeUndefined()
    const schema = body.response_format.json_schema.schema
    expect(schema).toMatchObject({ type: 'object', additionalProperties: false, required: ['careers'] })
    const item = schema.properties.careers.items
    expect(item.additionalProperties).toBe(false)
    expect(item.required.toSorted()).toEqual(Object.keys(career).toSorted())
    expect(Object.values(item.properties).every(property => !Object.hasOwn(property as object, 'default'))).toBe(true)
    expect(result).toMatchObject({ success: true, careers: [{ onetId: career.onetId, slug: occupation.slug, salaryRange: '$100,000/yr', jobGrowth: 'Bright' }] })
    expect(getOccupationsByCodes).toHaveBeenCalledWith([career.onetId])
    expect(claimRecommendationRun).toHaveBeenCalledWith(expect.objectContaining({ model, sessionId: 'session-1' }))
    expect(recommendationValues).toHaveBeenCalledWith([expect.objectContaining({ runId: 'run-1', onetId: career.onetId })])
  })

  it('streams role-play from real provider SSE into the existing client data protocol', async () => {
    const chunks = [
      { choices: [{ index: 0, delta: { role: 'assistant', content: 'I build ' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: 'software.' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage },
    ]
    const sse = chunks.map(chunk => `data: ${JSON.stringify({ id: 'chat-1', object: 'chat.completion.chunk', created: 1, model, ...chunk })}\n\n`).join('') + 'data: [DONE]\n\n'
    const fetch = providerResponse(new Response(sse, { headers: { 'content-type': 'text/event-stream' } }))

    const { POST } = await import('@/app/api/careers/chat/route')
    const response = await POST(new Request('http://localhost/api/careers/chat', {
      method: 'POST',
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'What do you do?' }],
        careerContext: {
          title: career.title, onetCode: career.onetId, shortDescription: career.description,
          tasks: [], skills: [], knowledge: [], workActivities: [], technology: [],
          jobZone: { number: 4, name: 'Considerable preparation', description: '' },
          riasecTop: ['I'], salaryMedian: '$100,000/yr', outlook: 'Bright',
        },
        recommendationContext: null,
      }),
    }))
    const stream = await response.text()
    const body = requestBody(fetch)
    expect(body).toMatchObject({ model, reasoning_effort: 'none', stream: true })
    expect(body.response_format).toBeUndefined()
    expect(body.messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'user', content: 'What do you do?' })]))
    expect(response.status).toBe(200)
    expect(response.headers.get('x-vercel-ai-data-stream')).toBe('v1')
    const lines = stream.trim().split('\n')
    expect(lines.filter(line => line.startsWith('0:')).map(line => JSON.parse(line.slice(2)))
      .join('')).toBe('I build software.')
    expect(lines.some(line => line.startsWith('d:') && JSON.parse(line.slice(2)).finishReason === 'stop')).toBe(true)
    expect(lines.some(line => line.startsWith('3:'))).toBe(false)
  })
})
