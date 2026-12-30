'use server'

import { createOpenAI } from '@ai-sdk/openai'
import { generateObject } from 'ai'
import { and, desc, eq, isNotNull } from 'drizzle-orm'
import { getOrCreateUserId } from '@/lib/auth/identity'
import { db } from '@/db'
import {
  assessmentSessions, careerRecommendations,
  recommendationRuns, userInterests,
} from '@/db/schema'
import { mergeCareerWithOnet } from '@/lib/career/recommendation-onet'
import { hasScene } from '@/lib/scenes'
import { getOccupationsByCodes } from '@/lib/onet/occupations'
import { CareerRecommendation, CareersResponseSchema } from '@/lib/schemas/career'
import { AssessmentResult, ENGINE_VERSION, formatResultForPrompt } from '@/lib/assessment'

const openai = createOpenAI({
  compatibility: 'strict',
  apiKey: process.env.OPENAI_API_KEY,
})

const MAX_INTEREST_LENGTH = 64
const MAX_INTERESTS = 30
const MODEL_ID = 'gpt-6-luna'

/**
 * Sanitize free-text interests before interpolating them into the OpenAI prompt.
 *
 * Mitigates: oversized payload attacks (item count / per-item length), control
 * characters, and code-fence / HTML delimiter injection (backtick, angle brackets).
 *
 * Does NOT attempt to block plain-text role-injection phrases ("System:",
 * "Ignore previous instructions", etc.). That is handled at a higher layer by:
 *   1. Zod output schema (CareersResponseSchema) — structurally validates the
 *      model response so a poisoned payload cannot return arbitrary data.
 *   2. OpenAI role separation — interests are interpolated into the user turn,
 *      not the system turn, so text that says "System:" does not elevate
 *      privileges at the wire level.
 */
function sanitizeInterestsForPrompt(rawInterests: string[]): string[] {
  return rawInterests
    .slice(0, MAX_INTERESTS)
    .map(interest =>
      interest
        // Strip C0 + DEL + C1 control characters
        .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
        .replace(/[`<>]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_INTEREST_LENGTH),
    )
    .filter(interest => interest.length > 0)
}

export async function generateCareerRecommendationsAction(): Promise<
  { success: boolean, careers?: CareerRecommendation[], error?: string }
> {
  const startedAt = Date.now()
  try {
    const { id: userId } = await getOrCreateUserId()

    // Durable rate limit on a paid model call: at most one generation per
    // minute per user, enforced from recommendation_runs (indexed on
    // user_id + created_at), so it survives serverless instance recycling.
    const [lastRun] = await db.select({ createdAt: recommendationRuns.createdAt })
      .from(recommendationRuns)
      .where(eq(recommendationRuns.userId, userId))
      .orderBy(desc(recommendationRuns.createdAt))
      .limit(1)
    if (lastRun?.createdAt && Date.now() - lastRun.createdAt.getTime() < 60_000) {
      return { success: false, error: 'Recommendations were just generated — try again in a minute' }
    }

    const [latest] = await db.select().from(assessmentSessions)
      .where(and(
        eq(assessmentSessions.userId, userId),
        isNotNull(assessmentSessions.completedAt),
      ))
      .orderBy(desc(assessmentSessions.completedAt))
      .limit(1)
    if (!latest?.result) {
      return { success: false, error: 'Complete the assessment before requesting careers' }
    }

    const interestRows = await db.select({ interest: userInterests.interest })
      .from(userInterests)
      .where(eq(userInterests.userId, userId))
      .orderBy(userInterests.createdAt)
    const cleanInterests = sanitizeInterestsForPrompt(interestRows.map(r => r.interest))
    const profile = formatResultForPrompt(latest.result as AssessmentResult)
    const prompt = `
${profile}

Selected Interests:
${cleanInterests.join(', ')}

Suggest 10 career paths that match the profile above. For each, return:
- title, description, onetId (valid O*NET-SOC code like 15-1252.00), whyItMatches, jobGrowth, salaryRange.
Title and description can be short; salary, job outlook, and interest codes are filled from national O*NET data automatically when the code is in our catalog. Use "—" for unknown jobGrowth or salaryRange.
Respond with a JSON object containing the careers array.
    `.trim()

    const result = await generateObject({
      // AI SDK v4 does not recognize Luna as supporting structured output by
      // default. Explicitly use the Chat Completions JSON Schema contract.
      model: openai.chat(MODEL_ID, { structuredOutputs: true }),
      mode: 'json',
      providerOptions: { openai: { reasoningEffort: 'none' } },
      system: `You are a career counselor. Use the Holland code, confidence bands, work values, and work context to recommend careers that fit. Hedge explicitly when any scale is low confidence. For onetId you MUST use a real O*NET-SOC occupation code in the form ##-####.## (e.g. 15-1252.00, 29-1141.00). Do not invent codes.`,
      prompt,
      schema: CareersResponseSchema,
    })

    if (!result) {
      throw new Error('No response from OpenAI')
    }

    // Enrich from local O*NET mirror: slugs, titles, pay, outlook, Holland codes.
    const codes = result.object.careers.map(c => c.onetId)
    const onetByCode = await getOccupationsByCodes(codes)
    const mergedCareers: CareerRecommendation[] = result.object.careers.map((c) => {
      const merged = mergeCareerWithOnet(c, onetByCode.get(c.onetId))
      return { ...merged, hasScene: hasScene(merged.onetId) }
    })

    // NOTE: these two inserts are NOT wrapped in a transaction. The Neon HTTP
    // driver (`@neondatabase/serverless`) supports only a batch-style transaction
    // API, which does not let us read `run.id` from the first insert before
    // issuing the second. A failed second insert therefore leaves an orphan
    // `recommendation_runs` row; `careers/page.tsx` handles that by matching
    // the latest run that has recommendations. When we move to a node-postgres
    // or pooled driver this can become a proper `db.transaction(...)`.
    const [run] = await db.insert(recommendationRuns).values({
      userId,
      sessionId: latest.id,
      interestsSnapshot: cleanInterests,
      prompt,
      model: MODEL_ID,
      engineVersion: ENGINE_VERSION,
      durationMs: Date.now() - startedAt,
    })
      .returning({ id: recommendationRuns.id })
    if (!run) throw new Error('Recommendation run insert returned no row')

    await db.insert(careerRecommendations).values(
      mergedCareers.map((c, i) => ({
        runId: run.id,
        userId,
        rank: i + 1,
        onetId: c.onetId,
        slug: c.slug ?? null,
        title: c.title,
        description: c.description,
        whyItMatches: c.whyItMatches,
        jobGrowth: c.jobGrowth,
        salaryRange: c.salaryRange,
      })),
    )

    return {
      success: true,
      careers: mergedCareers,
    }
  }
  catch (error) {
    console.error('Error generating career recommendations:', error)
    // Note: we intentionally do NOT write a "failed run" row here.
    // `recommendation_runs.session_id` is NOT NULL and FKs to
    // `assessment_sessions.id`; any sentinel / placeholder UUID would fail
    // the FK constraint, and if the failure happened before we located a
    // session there is no valid id to attach. Telemetry for failed prompt
    // assembly lives in logs until a nullable-session or separate
    // failure-log table exists.
    return { success: false, error: 'Failed to generate career recommendations' }
  }
}
