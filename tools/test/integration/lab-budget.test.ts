import { describe, it, expect, beforeEach, afterEach } from "vitest"
import fs from "node:fs/promises"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { createTempWorktree, destroyTempWorktree, mockContext } from "../helpers/setup"
import { createSandbox } from "../../lab/core/sandbox"
import { readRegistry } from "../../lab/core/registry"
import { removeWorktree } from "../../lab/core/git"
import { DEFAULT_CONTEXT_TOKEN_BUDGET, estimateContextTokens, measureContextCost } from "../../lab/core/budget"
import { labPolicyFile, readLabPolicy } from "../../lab/core/policy"
import speckitLab from "../../speckit-lab"
import type { LabSandbox } from "../../lab/core/types"

let repo: string
let sandbox: LabSandbox

function git(args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

async function writePolicy(value: Record<string, unknown>): Promise<void> {
  await fs.mkdir(path.dirname(labPolicyFile(repo)), { recursive: true })
  await fs.writeFile(labPolicyFile(repo), `${JSON.stringify(value, null, 2)}\n`, "utf-8")
}

beforeEach(async () => {
  repo = await createTempWorktree()
  git(["init", "-q"])
  git(["config", "user.email", "budget@example.com"])
  git(["config", "user.name", "Budget Tester"])
  await fs.writeFile(path.join(repo, "package.json"), JSON.stringify({ name: "budget-fixture", scripts: {} }, null, 2), "utf-8")
  await fs.writeFile(path.join(repo, "README.md"), "base\n", "utf-8")
  git(["add", "-A"])
  git(["commit", "-m", "base"])
  sandbox = await createSandbox({ projectRoot: repo, adapter: "integrity" })
})

afterEach(async () => {
  const registry = await readRegistry(repo).catch(() => null)
  for (const entry of registry?.sandboxes ?? []) {
    if (entry.status !== "destroyed") {
      await removeWorktree(entry.repoRoot, entry.sandboxRoot).catch(() => null)
    }
  }
  await destroyTempWorktree(repo)
})

describe("lab context budget", () => {
  it("estimates tokens, bytes and the largest contributor of a command output", () => {
    expect(estimateContextTokens("")).toBe(0)
    expect(estimateContextTokens("1234")).toBe(1)
    expect(estimateContextTokens("12345")).toBe(2)

    const output = `Header\n\n${"x".repeat(50)}\n\nsmall`
    const cost = measureContextCost(output)
    expect(cost.chars).toBe(output.length)
    expect(cost.bytes).toBe(Buffer.byteLength(output, "utf-8"))
    expect(cost.estimatedTokens).toBe(estimateContextTokens(output))
    expect(cost.largest).toEqual({ label: "x".repeat(50), chars: 50 })

    const unicode = measureContextCost("á")
    expect(unicode.chars).toBe(1)
    expect(unicode.bytes).toBe(2)

    const longLine = measureContextCost("y".repeat(120))
    expect(longLine.largest?.label.endsWith("...")).toBe(true)
    expect(longLine.largest?.label.length).toBe(80)
  })

  it("returns the command and records its cost while the output stays under the cap", async () => {
    const result = await speckitLab.execute({ subcommand: "status", id: sandbox.id }, mockContext(repo))

    expect(result.title).toContain("Lab Sandbox")
    expect(result.output).toContain(sandbox.id)
    expect(result.metadata).toMatchObject({
      contextBudget: {
        limitTokens: DEFAULT_CONTEXT_TOKEN_BUDGET,
        exceeded: false,
        chars: result.output.length,
      },
    })
    const contextBudget = (result.metadata as { contextBudget: { estimatedTokens: number; bytes: number } }).contextBudget
    expect(contextBudget.estimatedTokens).toBeLessThanOrEqual(DEFAULT_CONTEXT_TOKEN_BUDGET)
    expect(contextBudget.bytes).toBeGreaterThanOrEqual(result.output.length)
  })

  it("refuses loudly over the cap and names the largest contributor", async () => {
    await writePolicy({ contextTokenBudget: 1 })

    const result = await speckitLab.execute({ subcommand: "status", id: sandbox.id }, mockContext(repo))

    expect(result.title).toBe("Lab Context Budget Exceeded")
    expect(result.output).toContain("Lab context budget exceeded")
    expect(result.output).toContain("Largest contributor:")
    expect(result.output).toContain("contextTokenBudget")
    expect(result.output).toContain(labPolicyFile(repo))
    expect(result.output).not.toContain("No run has been recorded yet.")
    expect(result.output.length).toBeLessThan(500)
    expect(result.metadata).toMatchObject({
      contextBudget: {
        limitTokens: 1,
        exceeded: true,
      },
    })
    const contextBudget = (result.metadata as { contextBudget: { estimatedTokens: number; largestContributor: { chars: number } | null } }).contextBudget
    expect(contextBudget.estimatedTokens).toBeGreaterThan(1)
    expect(contextBudget.largestContributor?.chars).toBeGreaterThan(0)
  })

  it("applies a configurable cap at the exact token boundary", async () => {
    const under = await speckitLab.execute({ subcommand: "status", id: sandbox.id }, mockContext(repo))
    const tokens = (under.metadata as { contextBudget: { estimatedTokens: number } }).contextBudget.estimatedTokens

    await writePolicy({ contextTokenBudget: tokens })
    const atCap = await speckitLab.execute({ subcommand: "status", id: sandbox.id }, mockContext(repo))
    expect(atCap.title).toContain("Lab Sandbox")
    expect(atCap.metadata).toMatchObject({ contextBudget: { limitTokens: tokens, exceeded: false } })

    await writePolicy({ contextTokenBudget: tokens - 1 })
    const overCap = await speckitLab.execute({ subcommand: "status", id: sandbox.id }, mockContext(repo))
    expect(overCap.title).toBe("Lab Context Budget Exceeded")
  })

  it("falls back to the default budget for invalid policy values", async () => {
    for (const value of [0, -5, 3.5, "500", null, true]) {
      await writePolicy({ contextTokenBudget: value })
      expect((await readLabPolicy(repo)).contextTokenBudget).toBe(DEFAULT_CONTEXT_TOKEN_BUDGET)
    }

    await writePolicy({ contextTokenBudget: 7 })
    expect((await readLabPolicy(repo)).contextTokenBudget).toBe(7)
  })
})
