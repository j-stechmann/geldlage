import { createHash } from "node:crypto"
import type { SessionClaims } from "@/lib/auth/session"

/**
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
