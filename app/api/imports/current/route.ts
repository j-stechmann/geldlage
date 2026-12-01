import { NextRequest, NextResponse } from "next/server"
import { and, desc, eq, inArray } from "drizzle-orm"
import { getDb } from "@/lib/db"
import { importBatches } from "@/lib/db/schema"
import { withLabelCounters } from "@/lib/import/counters"
import { requireSession, unauthorized } from "@/lib/auth/guard"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const ACTIVE_STATUSES = ["parsing", "importing", "labeling"]
const TERMINAL_STATUSES = ["completed", "failed"]
/** How many recent terminal outcomes a page load may replay. */
const RECENT_TERMINAL_LIMIT = 10

/**
 * Full-page-load bootstrap for the import progress UI: the newest active
 * batch (so a reload / freshly opened tab can resume the 1 Hz poll) and the
 * newest terminal outcomes (so failures and completions that landed while
 * the page was away are not silent). The client filters out the outcomes it
 * has already acknowledged. Both reads are scoped to the session user.
 *
 * Only `active` is live-counter decorated: the pill needs the current label
 * progress, while the terminal toasts read the stored row counts. Decorating
 * the whole terminal window would add one counter query per row.
 */
export async function GET(request: NextRequest) {
  const session = await requireSession(request)
  if (!session) return unauthorized()
  const db = getDb()

  // The newest active batch is also the newest batch overall whenever that
  // one is active, so a separate "latest overall" read would be redundant.
  const active =
    db
      .select()
      .from(importBatches)
      .where(
        and(
          eq(importBatches.userId, session.uid),
          inArray(importBatches.status, ACTIVE_STATUSES)
        )
      )
      .orderBy(desc(importBatches.createdAt))
      .limit(1)
      .get() ?? null

  // `updatedAt` is when the outcome became final (nothing bumps a terminal
  // row afterwards), so this window is the most recent outcomes, newest first.
  const terminals = db
    .select()
    .from(importBatches)
    .where(
      and(
        eq(importBatches.userId, session.uid),
        inArray(importBatches.status, TERMINAL_STATUSES)
      )
    )
    .orderBy(desc(importBatches.updatedAt))
    .limit(RECENT_TERMINAL_LIMIT)
    .all()

  return NextResponse.json({
    userId: session.uid,
    active: active ? withLabelCounters(active) : null,
    terminals,
  })
}
