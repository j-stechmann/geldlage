import { NextRequest, NextResponse } from "next/server"
import { getDb } from "@/lib/db"
import { withLabelCountersMany } from "@/lib/import/counters"
import { activeImportsQuery, historyRowsQuery } from "@/lib/import/active-query"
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
    const recent = historyRowsQuery(tx, session.uid).all()
    // A stuck active run can be older than the 50 newest rows; without this
    // merge it would be in neither the bootstrap (only the newest active) nor
    // the history, so the documented "Fortschritt anzeigen" recovery path
    // would silently disappear. Label-rule re-points can fan out to many
    // batches, so each extra read is independently bounded to 50: both the
    // oldest and newest ends are kept, and the dedupe collapses the overlap.
    const byId = new Map(recent.map((batch) => [batch.id, batch]))
    // Return both ends of the active set: the oldest stuck run must remain
    // reachable even beyond the 50 newest rows, while a large label-rule
    // fan-out must not hide a newer active run in the middle of the window.
    // 50+50 still bounds the response; the dedupe keeps the overlap single.
    for (const order of ["oldest", "newest"] as const) {
      for (const active of activeImportsQuery(tx, session.uid, order)
        .limit(50)
        .all()) {
        byId.set(active.id, active)
      }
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
