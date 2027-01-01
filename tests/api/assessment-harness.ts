import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { vi } from 'vitest'
import { db } from '@/db'
import { assessmentSessions } from '@/db/schema'
import { getOrCreateUserId } from '@/lib/auth/identity'
import { POST } from '@/app/api/assessment/response/route'
import { items } from '@/app/_data/items'
import { chooseFirstItem, initialPosterior, startSession, type GradeBand, type ResponseChoice } from '@/lib/assessment'

type ResponseRow = {
  id: string
  sessionId: string
  itemId: string
  position: number
  choice: ResponseChoice
  responseMs: number | null
  respondedAt: Date | null
}

function requiresNull(predicate: SQL, column: 'completed_at' | 'abandoned_at') {
  return new PgDialect().sqlToQuery(predicate).sql.includes(`"${column}" is null`)
}

// Keep the real handlers, schema predicates, item bank, and engine. Only the
// persistence boundary is replaced; rows survive response and resume calls.
export function setupSession(gradeBand: GradeBand | null = null) {
  const session = {
    id: 'skip-session', userId: 'u1', gradeBand,
    posterior: initialPosterior({ gradeBand: gradeBand ?? undefined }), completedAt: null as Date | null,
    abandonedAt: null as Date | null,
    result: null as unknown,
  }
  const first = chooseFirstItem(items, startSession({ bank: items }))
  const rows: ResponseRow[] = [{
    id: 'row-1', sessionId: session.id, itemId: first.id, position: 1,
    choice: null, responseMs: null, respondedAt: null,
  }]
  let requestedItemId = first.id
  let loseUpdate = false
  let beforeNextInsert: (() => Promise<void>) | null = null
  let afterRecord: (() => Promise<void>) | null = null
  let abandonBeforeCompletion = false
  const completions: Date[] = []
  const shownWhere = vi.fn()
  const responseUpdateWhere = vi.fn()
  const sessionUpdateWhere = vi.fn()

  vi.mocked(getOrCreateUserId).mockResolvedValue({ id: 'u1', isGuest: false })
  vi.mocked(db.select).mockImplementation(() => ({
    from: (table: unknown) => {
      if (table === assessmentSessions) {
        return { where: (predicate: SQL) => ({
          limit: async () => {
            const hidden = (session.completedAt && requiresNull(predicate, 'completed_at'))
              || (session.abandonedAt && requiresNull(predicate, 'abandoned_at'))
            return hidden ? [] : [session]
          },
          orderBy: () => ({ limit: async () => session.completedAt ? [session] : [] }),
        }) }
      }
      return {
        where: (predicate: unknown) => ({
          limit: async () => {
            shownWhere(predicate)
            return rows.filter(r => r.itemId === requestedItemId && r.respondedAt === null).slice(0, 1)
          },
          orderBy: async () => rows.map(r => ({ ...r })),
        }),
      }
    },
  }) as never)
  vi.mocked(db.update).mockImplementation((table: unknown) => ({
    set: (values: object) => ({
      where: (predicate: SQL) => {
        if (table === assessmentSessions) {
          sessionUpdateWhere(predicate)
          if ('completedAt' in values && abandonBeforeCompletion) {
            session.abandonedAt = new Date()
            return { returning: async () => [] }
          }
          if ((session.completedAt && requiresNull(predicate, 'completed_at'))
            || (session.abandonedAt && requiresNull(predicate, 'abandoned_at'))) {
            return Object.assign(Promise.resolve(), { returning: async () => [] })
          }
          if ('completedAt' in values) completions.push(values.completedAt as Date)
          Object.assign(session, values)
          return Object.assign(Promise.resolve(), { returning: async () => [{ id: session.id }] })
        }
        responseUpdateWhere(predicate)
        const row = rows.find(r => r.itemId === requestedItemId && r.respondedAt === null)
        if (loseUpdate || !row) return { returning: async () => [] }
        Object.assign(row, values)
        return { returning: async () => {
          const hook = afterRecord
          afterRecord = null
          await hook?.()
          return [{ id: row.id }]
        } }
      },
    }),
  }) as never)
  vi.mocked(db.insert).mockReturnValue({
    values: (values: Pick<ResponseRow, 'sessionId' | 'itemId' | 'position'>) => {
      const insert = async (ignoreConflict = false) => {
        const hook = beforeNextInsert
        beforeNextInsert = null
        await hook?.()
        if (rows.some(r => r.position === values.position)) {
          if (ignoreConflict) return
          throw new Error('duplicate session position')
        }
        rows.push({ ...values, id: `row-${rows.length + 1}`, choice: null, responseMs: null, respondedAt: null })
      }
      return {
        then: (resolve: () => void, reject: (err: unknown) => void) => insert().then(resolve, reject),
        onConflictDoNothing: () => insert(true),
      }
    },
  } as never)

  const submit = async (itemId: string, choice: ResponseChoice) => {
    requestedItemId = itemId
    return POST(new Request('http://x/api/assessment/response', {
      method: 'POST',
      body: JSON.stringify({ sessionId: session.id, itemId, choice, responseMs: 1234 }),
    }))
  }
  return { session, first, rows, completions, submit, shownWhere, responseUpdateWhere, sessionUpdateWhere,
    abandonBeforeCompletion: () => {
      abandonBeforeCompletion = true
    },
    beforeInsert: (hook: () => Promise<void>) => {
      beforeNextInsert = hook
    },
    afterRecord: (hook: () => Promise<void>) => {
      afterRecord = hook
    },
    loseUpdate: () => {
      loseUpdate = true
    } }
}
