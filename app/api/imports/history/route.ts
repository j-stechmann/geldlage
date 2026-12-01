import { NextRequest, NextResponse } from "next/server"
import { desc, eq } from "drizzle-orm"
import { getDb } from "@/lib/db"
import { importBatches } from "@/lib/db/schema"
import { withLabelCountersMany } from "@/lib/import/counters"
import { activeImportsQuery } from "@/lib/import/active-query"
import { requireSession, unauthorized } from "@/lib/auth/guard"
import type { ImportHistoryResponse } from "@/lib/contracts/imports"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
  const session = await requireSession(request)
  if (!session) return unauthorized()
  const db = getDb()
  // One snapshot for both reads: a batch finishing between a separate recent
  // read and active read could otherwise be in neither (too old for the 50,
  // no longer active) and disappear from the restore path permanently.
  const batches = db.transaction((tx) => {
    const recent = tx
      .select()
      .from(importBatches)
      .where(eq(importBatches.userId, session.uid))
      .orderBy(desc(importBatches.createdAt), desc(importBatches.id))
      .limit(50)
      .all()
    // A stuck active run can be older than the 50 newest rows; without this
    // merge it would be in neither the bootstrap (only the newest active) nor
    // the history, so the documented "Fortschritt anzeigen" recovery path
    // would silently disappear. Label-rule re-points can fan out to many
    // batches, so the extra read is independently bounded and oldest-first:
    // the recovery target is the old stuck run, not the newest re-point.
    const byId = new Map(recent.map((batch) => [batch.id, batch]))
    for (const active of activeImportsQuery(tx, session.uid, "oldest")
      .limit(50)
      .all()) {
      byId.set(active.id, active)
    }
    return [...byId.values()].sort((a, b) =>
      a.createdAt === b.createdAt
        ? a.id === b.id
          ? 0
          : a.id < b.id
            ? 1
            : -1
        : a.createdAt < b.createdAt
          ? 1
          : -1
    )
  })
  // One grouped counter read for the whole page instead of N+1 scans.
  const payload: ImportHistoryResponse = {
    batches: withLabelCountersMany(batches),
  }
  return NextResponse.json(payload)
}
