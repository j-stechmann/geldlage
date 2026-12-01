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

/**
 * Full-page-load bootstrap for the import progress UI: the newest active
 * batch (so a reload / freshly opened tab can resume the 1 Hz poll) and the
 * newest batch overall when it is terminal (so a failure or completion that
 * landed while the page was away is not silent). Both are live-counter
 * decorated, and both are scoped to the session user.
 */
export async function GET(request: NextRequest) {
  const session = await requireSession(request)
  if (!session) return unauthorized()
  const db = getDb()

  const latest = db
    .select()
    .from(importBatches)
    .where(eq(importBatches.userId, session.uid))
    .orderBy(desc(importBatches.createdAt))
    .limit(1)
    .get()

  const latestTerminal =
    latest && TERMINAL_STATUSES.includes(latest.status) ? latest : null

  const active =
    latest && ACTIVE_STATUSES.includes(latest.status)
      ? latest
      : db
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
          .get()

  return NextResponse.json({
    userId: session.uid,
    active: active ? withLabelCounters(active) : null,
    latestTerminal: latestTerminal ? withLabelCounters(latestTerminal) : null,
  })
}
