import 'server-only'
import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { recommendationRuns } from '@/db/schema'

type ClaimInput = Pick<
  typeof recommendationRuns.$inferInsert,
  'userId' | 'sessionId' | 'interestsSnapshot' | 'prompt' | 'model' | 'engineVersion'
>

/**
 * Claim this user's one generation per minute by writing its
 * `recommendation_runs` row before the paid model call. Returns the run id, or
 * null when the user already has a run from the last minute.
 *
 * `db.batch` runs both statements in one transaction. The advisory lock makes a
 * second request for the same user wait for the first to commit, and the insert
 * is its own statement so that it then sees the first request's row.
 */
export async function claimRecommendationRun(run: ClaimInput): Promise<string | null> {
  const id = crypto.randomUUID()
  const [, inserted] = await db.batch([
    db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`recommendation_runs:${run.userId}`}::text, 0))`),
    db.execute(sql`
      INSERT INTO recommendation_runs
        (id, user_id, session_id, interests_snapshot, prompt, model, engine_version)
      SELECT
        ${id}::uuid, ${run.userId}::text, ${run.sessionId}::uuid,
        ${sql.param(run.interestsSnapshot, recommendationRuns.interestsSnapshot)}::text[],
        ${run.prompt}::text, ${run.model}::text, ${run.engineVersion}::text
      WHERE NOT EXISTS (
        SELECT 1 FROM recommendation_runs
        WHERE user_id = ${run.userId}::text AND created_at > now() - interval '60 seconds'
      )
    `),
  ])
  return inserted.rowCount === 1 ? id : null
}

/** Give the claim back after a failed generation, so the user can retry at once. */
export async function releaseRecommendationRun(id: string): Promise<void> {
  await db.delete(recommendationRuns).where(eq(recommendationRuns.id, id))
}
