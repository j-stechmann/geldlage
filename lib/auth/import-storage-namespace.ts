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
 * Hashing keeps the value localStorage-key-safe and does not put the subject
 * verbatim (or as a readable delimiter-joined pair) into client-side storage.
 * It is deterministic and unsalted, so it provides key safety/opacity, not
 * secrecy against someone who can run the same guess locally.
 */
export function importStorageNamespace(
  session: Pick<SessionClaims, "iss" | "sub">
): string {
  // JSON encodes the pair unambiguously: concatenating with a delimiter would
  // let issuer/subject values containing that delimiter (subjects are opaque
  // provider strings, not URLs) alias two identities onto one namespace.
  return createHash("sha256")
    .update(JSON.stringify([session.iss, session.sub]))
    .digest("hex")
    .slice(0, 32)
}
