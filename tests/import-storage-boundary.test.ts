import { describe, expect, it } from "vitest"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const ROOTS = ["app", "components", "hooks", "lib"]
const SOURCE = /\.(?:ts|tsx)$/

/**
 * Modules that must never reach a client component: Node `crypto`, drizzle,
 * better-sqlite3 or any service that opens the database. The client can only
 * see the plain wire shapes (`lib/contracts/imports.ts`) and the browser
 * implementation (`lib/import/browser-store.ts`).
 */
const SERVER_ONLY_MODULES = [
  "@/lib/auth/guard",
  "@/lib/auth/import-storage-namespace",
  "@/lib/auth/users",
  "@/lib/db",
  "@/lib/db/schema",
  "@/lib/import/active-query",
  "@/lib/import/counters",
  "@/lib/import/epoch",
  "@/lib/import/pipeline",
  "@/lib/labeller/service",
]

function sourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...sourceFiles(path))
    else if (SOURCE.test(entry.name)) files.push(path)
  }
  return files
}

function importSpecifiers(source: string): string[] {
  const specifiers = [
    ...source.matchAll(/(?:from\s+|import\s*\()\s*["']([^"']+)["']/g),
  ].map((match) => match[1])
  // Side-effect imports (`import "@/lib/db"`) have no `from`/parentheses.
  for (const match of source.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) {
    specifiers.push(match[1])
  }
  return specifiers
}

describe("server-only import modules", () => {
  it("are never imported by a client component", () => {
    const violations = ROOTS.flatMap((root) => sourceFiles(root)).flatMap(
      (file) => {
        const source = readFileSync(file, "utf8")
        if (!source.includes('"use client"')) return []
        return importSpecifiers(source)
          .filter((specifier) =>
            SERVER_ONLY_MODULES.some(
              (module) =>
                specifier === module || specifier.startsWith(`${module}/`)
            )
          )
          .map((specifier) => `${file} → ${specifier}`)
      }
    )

    expect(violations).toEqual([])
  })
})
