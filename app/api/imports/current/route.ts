import { NextRequest, NextResponse } from "next/server"
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm"
import { getDb } from "@/lib/db"
import { ACTIVE_IMPORT_STATUS_SQL, importBatches } from "@/lib/db/schema"
import { withLabelCountersMany } from "@/lib/import/counters"
import { requireSession, unauthorized } from "@/lib/auth/guard"
import { importStorageNamespace } from "@/lib/auth/import-storage-namespace"
import {
  IMPORT_RECENT_OUTCOME_LIMIT,
  TERMINAL_IMPORT_STATUSES,
  type ImportBootstrapResponse,
} from "@/lib/contracts/imports"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * Ignore stale terminal outcomes; they belong in the history, not a toast.
 * 24 h covers an import that ran overnight / while the page was closed,
 * without replaying last week's completions after a long absence. The
 * comparison is inclusive (`updatedAt >= now - 24 h`).
 */
const RECENT_TERMINAL_MAX_AGE_MS = 24 * 60 * 60 * 1000

/**
 * Full-page-load bootstrap for the import progress UI: the newest active
 * batch (so a reload / freshly opened tab can resume the 1 Hz poll) and the
 * newest terminal outcomes (so failures and completions that landed while
 * the page was away are not silent). The client filters out the outcomes it
 * has already acknowledged. Both reads are scoped to the session user and
 * live-counter decorated in one grouped read, so every returned batch obeys
 * the same done + failed + pending = total invariant.
 */
export async function GET(request: NextRequest) {
  const session = await requireSession(request)
  if (!session) return unauthorized()
  // requireSession also proves uid still owns (issuer, subject), so the
  // uid-scoped rows and the issuer+subject-scoped storageId agree.
  const db = getDb()

  // `updatedAt` is when the outcome became final; a terminal row only leaves
  // this set by being flipped back to `labeling` (and updated in the same
  // statement), so this window is the most recent outcomes, newest first.
  // Older outcomes are history, not "landed while the page was away" news.
  // `id` breaks timestamp ties deterministically so the LIMIT window cannot
  // reorder between requests (two batches completed in the same millisecond).
  const terminalCutoff = new Date(
    Date.now() - RECENT_TERMINAL_MAX_AGE_MS
  ).toISOString()

  // Both reads share one snapshot: a batch transitioning between separate
  // SELECTs must not appear as active *and* recent (or vanish between the
  // two). The counter read below deliberately sees live rows afterwards.
  const { active, recentOutcomes } = db.transaction((tx) => {
    // Old and new active batches can coexist (a newer import finishes while an
    // older labeling run continues), so select the newest active independently
    // of the terminal window below. `id` breaks same-millisecond ties so the
    // restored pill cannot flip between two newly created batches.
    const activeRow =
      tx
        .select()
        .from(importBatches)
        .where(
          and(
            eq(importBatches.userId, session.uid),
            // Literal statuses (not bound parameters) so SQLite can prove the
            // partial active-import index predicate; the constants come from
            // the same tuple as the DDL.
            sql`${importBatches.status} IN (${sql.raw(ACTIVE_IMPORT_STATUS_SQL)})`
          )
        )
        .orderBy(desc(importBatches.createdAt), desc(importBatches.id))
        .limit(1)
        .get() ?? null
    const outcomes = tx
      .select()
      .from(importBatches)
      .where(
        and(
          eq(importBatches.userId, session.uid),
          inArray(importBatches.status, [...TERMINAL_IMPORT_STATUSES]),
          gte(importBatches.updatedAt, terminalCutoff)
        )
      )
      .orderBy(desc(importBatches.updatedAt), desc(importBatches.id))
      .limit(IMPORT_RECENT_OUTCOME_LIMIT)
      .all()
    return { active: activeRow, recentOutcomes: outcomes }
  })

  // One grouped counter read for the whole window (the route is the global
  // page-load bootstrap, so N+1 scans here would run on every route).
  const decorated = withLabelCountersMany(
    active ? [active, ...recentOutcomes] : recentOutcomes
  )

  const payload: ImportBootstrapResponse = {
    storageId: importStorageNamespace(session),
    active: active ? decorated[0] : null,
    recentOutcomes: active ? decorated.slice(1) : decorated,
  }
  return NextResponse.json(payload)
}
