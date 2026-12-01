import { createHash } from "node:crypto"
import type { SessionClaims } from "@/lib/auth/session"

/**
 * Server-only: imports `node:crypto`, so a client component must never import
 * it (the Next build would reject the Node built-in). Only route handlers use
 * this; the returned hash is the value sent to the client.
 *
 * Opaque, stable per-identity namespace for browser-persisted import state
 * (acknowledged outcomes, dismissals). The OIDC issuer+subject pair is
 * durable across restarts and fresh-start DB wipes; `users.id` is an
 * AUTOINCREMENT key that can be recycled and must not name user storage.
 *
 * Hashing keeps the value localStorage-key-safe and avoids exposing the
 * subject verbatim in client-side storage.
 */
export function importStorageNamespace(
  session: Pick<SessionClaims, "iss" | "sub">
): string {
  return createHash("sha256")
    .update(`${session.iss}\n${session.sub}`)
    .digest("hex")
    .slice(0, 32)
}
