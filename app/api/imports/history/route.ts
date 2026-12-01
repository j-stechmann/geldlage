import { NextRequest, NextResponse } from "next/server"
import { desc, eq } from "drizzle-orm"
import { getDb } from "@/lib/db"
import { importBatches } from "@/lib/db/schema"
import { withLabelCountersMany } from "@/lib/import/counters"
import { requireSession, unauthorized } from "@/lib/auth/guard"
import type { ImportHistoryResponse } from "@/lib/contracts/imports"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
  const session = await requireSession(request)
  if (!session) return unauthorized()
  const db = getDb()
  const batches = db
    .select()
    .from(importBatches)
    .where(eq(importBatches.userId, session.uid))
    .orderBy(desc(importBatches.createdAt), desc(importBatches.id))
    .limit(50)
    .all()
  // One grouped counter read for the whole page instead of 50 N+1 scans.
  const payload: ImportHistoryResponse = {
    batches: withLabelCountersMany(batches),
  }
  return NextResponse.json(payload)
}
