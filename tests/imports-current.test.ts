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

  it("returns the session user id and empties when the user has no batches", async () => {
    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      userId: userA,
      active: null,
      terminals: [],
    })
  })

  it("returns the newest active batch and the recent terminal outcomes", async () => {
    seedBatch(userA, "old-labeling", "labeling", "2026-02-01T10:00:00.000Z")
    seedBatch(userA, "new-failed", "failed", "2026-02-01T11:00:00.000Z")

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.userId).toBe(userA)
    expect(body.active.id).toBe("old-labeling")
    expect(body.active.labelsTotal).toBe(0)
    expect(body.terminals[0].id).toBe("new-failed")
  })

  it("still reports older terminal outcomes when the newest batch is active", async () => {
    seedBatch(userA, "old-failed", "failed", "2026-02-01T10:00:00.000Z")
    seedBatch(userA, "new-parsing", "parsing", "2026-02-01T11:00:00.000Z")

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.active.id).toBe("new-parsing")
    expect(body.terminals.map((b: { id: string }) => b.id)).toEqual([
      "old-failed",
    ])
  })

  it("excludes active statuses from the terminal window", async () => {
    seedBatch(userA, "done", "completed", "2026-02-01T10:00:00.000Z")
    seedBatch(userA, "running", "importing", "2026-02-01T11:00:00.000Z")
    seedBatch(userA, "queued", "parsing", "2026-02-01T12:00:00.000Z")

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.terminals.map((b: { id: string }) => b.id)).toEqual(["done"])
  })

  it("orders terminal outcomes newest first", async () => {
    seedBatch(userA, "middle", "completed", "2026-02-01T11:00:00.000Z")
    seedBatch(userA, "oldest", "failed", "2026-02-01T10:00:00.000Z")
    seedBatch(userA, "newest", "completed", "2026-02-01T12:00:00.000Z")

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.terminals.map((b: { id: string }) => b.id)).toEqual([
      "newest",
      "middle",
      "oldest",
    ])
  })

  it("limits the terminal window to the newest 10", async () => {
    for (let i = 0; i < 12; i++) {
      const hour = String(i).padStart(2, "0")
      seedBatch(
        userA,
        `batch-${hour}`,
        i % 2 === 0 ? "completed" : "failed",
        `2026-02-01T${hour}:00:00.000Z`
      )
    }

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    const ids = body.terminals.map((b: { id: string }) => b.id)
    expect(ids).toHaveLength(10)
    expect(ids[0]).toBe("batch-11")
    expect(ids[9]).toBe("batch-02")
  })

  it("scopes both reads to the session user", async () => {
    seedBatch(userA, "a-labeling", "labeling", "2026-02-01T10:00:00.000Z")
    seedBatch(userB, "b-failed", "failed", "2026-02-01T11:00:00.000Z")

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.active.id).toBe("a-labeling")
    expect(body.terminals).toEqual([])
  })

  it("scopes the terminal read to the session user", async () => {
    seedBatch(userA, "a-completed", "completed", "2026-02-01T10:00:00.000Z")
    seedBatch(userB, "b-failed", "failed", "2026-02-01T11:00:00.000Z")

    const res = await getCurrentImport(
      await authedRequest("http://test/api/imports/current", userA)
    )
    const body = await res.json()

    expect(body.active).toBeNull()
    expect(body.terminals.map((b: { id: string }) => b.id)).toEqual([
      "a-completed",
    ])
  })
})
