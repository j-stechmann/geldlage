import { describe, expect, it } from "vitest"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const ROOTS = ["app", "components", "hooks", "lib"]
const SOURCE = /\.(?:ts|tsx)$/
const SERVER_MODULE = "import-storage-namespace"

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

describe("import-storage-namespace boundary", () => {
  it("is never imported by a client component", () => {
    const clientImports = ROOTS.flatMap((root) => sourceFiles(root)).filter(
      (file) => {
        const source = readFileSync(file, "utf8")
        return source.includes('"use client"') && source.includes(SERVER_MODULE)
      }
    )

    expect(clientImports).toEqual([])
  })
})
