import { describe, it, expect, beforeEach } from "vitest"
import { NextRequest } from "next/server"
import type { Db } from "@/lib/db"
import { importBatches } from "@/lib/db/schema"
import { GET as getCurrentImport } from "@/app/api/imports/current/route"
import { authedRequest, seedUser, setupTestDb } from "./helpers"

let db: Db
let userA: number
let userB: number

beforeEach(() => {
  ;({ db, userId: userA } = setupTestDb())
  userB = seedUser(db, "user-2")
})

function seedBatch(
  userId: number,
  id: string,
  status: string,
  createdAt: string
) {
  db.insert(importBatches)
    .values({
      id,
      userId,
      fileName: `${id}.csv`,
      status,
      createdAt,
      updatedAt: createdAt,
    })
    .run()
  return id
}

describe("GET /api/imports/current", () => {
  it("requires a session", async () => {
    const res = await getCurrentImport(
      new NextRequest(new Request("http://test/api/imports/current"))
    )
    expect(res.status).toBe(401)
  })

  it("returns the session user id and nulls when the user has no batches", async () => {
    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      userId: userA,
      active: null,
      latestTerminal: null,
    })
  })

  it("returns the newest active batch and the latest terminal outcome", async () => {
    seedBatch(userA, "old-labeling", "labeling", "2026-02-01T10:00:00.000Z")
    seedBatch(userA, "new-failed", "failed", "2026-02-01T11:00:00.000Z")

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.userId).toBe(userA)
    expect(body.active.id).toBe("old-labeling")
    expect(body.active.labelsTotal).toBe(0)
    expect(body.latestTerminal.id).toBe("new-failed")
  })

  it("does not report an older terminal outcome when the newest batch is active", async () => {
    seedBatch(userA, "old-completed", "completed", "2026-02-01T10:00:00.000Z")
    seedBatch(userA, "new-parsing", "parsing", "2026-02-01T11:00:00.000Z")

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.active.id).toBe("new-parsing")
    expect(body.latestTerminal).toBeNull()
  })

  it("scopes both reads to the session user", async () => {
    seedBatch(userA, "a-labeling", "labeling", "2026-02-01T10:00:00.000Z")
    seedBatch(userB, "b-failed", "failed", "2026-02-01T11:00:00.000Z")

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.active.id).toBe("a-labeling")
    expect(body.latestTerminal).toBeNull()
  })

  it("scopes the terminal read to the session user", async () => {
    // User A's newest batch is terminal, so the latestTerminal read actually
    // runs; user B's newer failure must not leak into it.
    seedBatch(userA, "a-completed", "completed", "2026-02-01T10:00:00.000Z")
    seedBatch(userB, "b-failed", "failed", "2026-02-01T11:00:00.000Z")

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.active).toBeNull()
    expect(body.latestTerminal.id).toBe("a-completed")
  })
})
