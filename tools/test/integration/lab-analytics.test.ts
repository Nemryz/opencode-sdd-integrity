import { describe, it, expect, beforeEach, afterEach } from "vitest"
import fs from "node:fs/promises"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { createTempWorktree, destroyTempWorktree, mockContext } from "../helpers/setup"
import { createSandbox } from "../../lab/core/sandbox"
import { readRegistry, runDir, writeRunSummary } from "../../lab/core/registry"
import { removeWorktree } from "../../lab/core/git"
import { createBaseline, writeBaseline } from "../../lab/core/baseline"
import { createCheckpoint, createSession } from "../../lab/core/session"
import { appendLabAudit } from "../../lab/core/audit"
import { formatRunSummary } from "../../lab/core/report"
import speckitLab from "../../speckit-lab"
import type { LabFlakeResult, LabRunSummary } from "../../lab/core/types"

let repo: string
let sandbox: Awaited<ReturnType<typeof createSandbox>>

function git(args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

function makeSummary(runId: string, overrides: Partial<LabRunSummary> = {}): LabRunSummary {
  const summary: LabRunSummary = {
    version: 1,
    runId,
    sandboxId: sandbox.id,
    adapter: "integrity",
    commit: "a".repeat(40),
    selection: { category: "unit" },
    startedAt: "2026-12-01T10:00:00.000Z",
    finishedAt: "2026-12-01T10:00:10.000Z",
    durationMs: 10000,
    status: "passed",
    steps: [],
    totals: { total: 5, passed: 5, failed: 0, skipped: 0, durationMs: 9000, slowest: [], failures: [] },
    coverage: null,
    notes: [],
    summaryPath: "",
    ...overrides,
  }
  summary.summaryPath = summary.summaryPath || path.join(runDir(repo, sandbox.id, runId), "summary.json")
  return summary
}

function flake(name: string, file: string): LabFlakeResult {
  return {
    classification: "flaky",
    failedTests: [{ name, file }],
    attempts: [
      { kind: "same", attempt: 1, files: [file], status: "passed", failed: [], durationMs: 100, logPath: "same.log", outputTail: "" },
      { kind: "shuffled", attempt: 2, files: [file], status: "passed", failed: [], durationMs: 100, logPath: "shuffled.log", outputTail: "" },
    ],
    seeds: ["1", "2"],
    notes: [],
  }
}

async function analytics(scope?: "session" | "run" | "all") {
  return speckitLab.execute({ subcommand: "analytics", ...(scope ? { scope } : {}) }, mockContext(repo))
}

beforeEach(async () => {
  repo = await createTempWorktree()
  git(["init", "-q"])
  git(["config", "user.email", "analytics@example.com"])
  git(["config", "user.name", "Analytics Tester"])
  await fs.writeFile(path.join(repo, "package.json"), JSON.stringify({ name: "analytics-fixture", scripts: {} }, null, 2), "utf-8")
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

describe("lab analytics", () => {
  it("writes zeroed reports for a project with no runs or sessions", async () => {
    const result = await analytics()
    const metadata = result.metadata as { jsonPath: string; markdownPath: string; runs: number; sessions: number }

    expect(result.title).toBe("Lab Analytics: all")
    expect(result.output).toContain("Runs: 0")
    expect(result.output).toContain("Sessions: 0")
    expect(metadata.runs).toBe(0)
    expect(metadata.sessions).toBe(0)

    const report = JSON.parse(await fs.readFile(metadata.jsonPath, "utf-8"))
    expect(report).toMatchObject({
      version: 1,
      scope: "all",
      runs: {
        total: 0,
        byStatus: { passed: 0, failed: 0, error: 0 },
        duration: { totalMs: 0, averageMs: 0, maxMs: 0 },
        failures: { runs: 0, tests: 0, top: [] },
        flakes: { runs: 0, total: 0, byClassification: { real: 0, flaky: 0, "order-dependent": 0, inconclusive: 0 } },
        retries: 0,
        regressions: { runs: 0, items: [] },
        cost: { estimatedTokens: 0, averageTokens: 0, largest: null },
        selections: [],
        tasks: [],
      },
      sessions: {
        total: 0,
        byStatus: { active: 0, resumed: 0, closed: 0, pruned: 0 },
        checkpoints: 0,
        resumes: 0,
        promotions: 0,
      },
    })
    expect(await fs.readFile(metadata.markdownPath, "utf-8")).toContain("# Lab Analytics")
  })

  it("aggregates runs, failures, flakes, retries, cost and task evolution", async () => {
    const summaries = [
      makeSummary("20261201100000-00000001", { durationMs: 10000, taskId: "task-a" }),
      makeSummary("20261201110000-00000002", {
        durationMs: 20000,
        status: "failed",
        taskId: "task-a",
        totals: {
          total: 5,
          passed: 3,
          failed: 2,
          skipped: 0,
          durationMs: 19000,
          slowest: [],
          failures: [
            { name: "a1", file: "a.test.ts" },
            { name: "a2", file: "a.test.ts" },
          ],
        },
        flakes: [flake("a1", "a.test.ts")],
      }),
      makeSummary("20261201120000-00000003", { durationMs: 30000, taskId: "task-a" }),
      makeSummary("20261201130000-00000004", {
        durationMs: 40000,
        status: "failed",
        taskId: "task-b",
        totals: {
          total: 5,
          passed: 4,
          failed: 1,
          skipped: 0,
          durationMs: 39000,
          slowest: [],
          failures: [{ name: "b1", file: "b.test.ts" }],
        },
      }),
      makeSummary("20261201140000-00000005", { durationMs: 50000, taskId: "task-b" }),
    ]
    for (const summary of summaries) await writeRunSummary(repo, summary)

    const result = await analytics("run")
    const metadata = result.metadata as { jsonPath: string }
    const report = JSON.parse(await fs.readFile(metadata.jsonPath, "utf-8"))

    expect(report.runs.total).toBe(5)
    expect(report.runs.byStatus).toEqual({ passed: 3, failed: 2, error: 0 })
    expect(report.runs.duration).toEqual({ totalMs: 150000, averageMs: 30000, maxMs: 50000 })
    expect(report.runs.failures).toMatchObject({ runs: 2, tests: 3 })
    expect(report.runs.failures.top).toEqual([
      { file: "a.test.ts", name: "a1", count: 1 },
      { file: "a.test.ts", name: "a2", count: 1 },
      { file: "b.test.ts", name: "b1", count: 1 },
    ])
    expect(report.runs.flakes).toMatchObject({
      runs: 1,
      total: 1,
      byClassification: { real: 0, flaky: 1, "order-dependent": 0, inconclusive: 0 },
    })
    expect(report.runs.retries).toBe(2)
    expect(report.runs.selections).toEqual([
      { adapter: "integrity", selection: { category: "unit" }, runs: 5, passed: 3, failed: 2, averageDurationMs: 30000 },
    ])
    const expectedTokens = summaries.reduce((sum, summary) => sum + Math.ceil(formatRunSummary(summary).length / 4), 0)
    const largest = [...summaries]
      .map((summary) => ({ runId: summary.runId, estimatedTokens: Math.ceil(formatRunSummary(summary).length / 4) }))
      .sort((a, b) => b.estimatedTokens - a.estimatedTokens)[0]
    expect(report.runs.cost.estimatedTokens).toBe(expectedTokens)
    expect(report.runs.cost.averageTokens).toBe(Math.round(expectedTokens / 5))
    expect(report.runs.cost.largest).toEqual(largest)
    expect(report.runs.tasks).toEqual([
      {
        taskId: "task-a",
        runs: 3,
        firstStatus: "passed",
        lastStatus: "passed",
        recovered: false,
        firstStartedAt: "2026-12-01T10:00:00.000Z",
        lastFinishedAt: "2026-12-01T10:00:10.000Z",
      },
      {
        taskId: "task-b",
        runs: 2,
        firstStatus: "failed",
        lastStatus: "passed",
        recovered: true,
        firstStartedAt: "2026-12-01T10:00:00.000Z",
        lastFinishedAt: "2026-12-01T10:00:10.000Z",
      },
    ])
  })

  it("detects regressions with the baseline comparison thresholds", async () => {
    const baselineRun = makeSummary("20261201100000-00000010")
    await writeBaseline(repo, createBaseline(baselineRun, baselineRun.commit ?? "a".repeat(40)))
    await writeRunSummary(
      repo,
      makeSummary("20261201110000-00000011", {
        durationMs: 20000,
        status: "failed",
        totals: {
          total: 5,
          passed: 4,
          failed: 1,
          skipped: 0,
          durationMs: 19000,
          slowest: [],
          failures: [{ name: "a1", file: "a.test.ts" }],
        },
      }),
    )

    const result = await analytics("run")
    const metadata = result.metadata as { jsonPath: string }
    const report = JSON.parse(await fs.readFile(metadata.jsonPath, "utf-8"))

    expect(report.runs.regressions.runs).toBe(1)
    expect(report.runs.regressions.items[0]).toMatchObject({
      runId: "20261201110000-00000011",
      sandboxId: sandbox.id,
      adapter: "integrity",
      selection: { category: "unit" },
    })
    expect(report.runs.regressions.items[0].regressions.length).toBeGreaterThan(0)
  })

  it("scopes reports to runs, sessions or both", async () => {
    await writeRunSummary(repo, makeSummary("20261201100000-00000020"))
    const session = await createSession({ projectRoot: repo, sandboxId: sandbox.id })
    await createCheckpoint(repo, session.id)
    await appendLabAudit({ kind: "lab_resume", projectRoot: repo, when: new Date().toISOString(), sandboxId: sandbox.id, details: { sessionId: session.id } })
    await appendLabAudit({ kind: "lab_promoted", projectRoot: repo, when: new Date().toISOString(), sandboxId: sandbox.id, details: { promotionId: "promotion-1" } })

    const onlyRuns = await analytics("run")
    const runsReport = JSON.parse(await fs.readFile((onlyRuns.metadata as { jsonPath: string }).jsonPath, "utf-8"))
    expect(runsReport.runs.total).toBe(1)
    expect(runsReport.sessions.total).toBe(0)

    const onlySessions = await analytics("session")
    const sessionsReport = JSON.parse(await fs.readFile((onlySessions.metadata as { jsonPath: string }).jsonPath, "utf-8"))
    expect(sessionsReport.runs.total).toBe(0)
    expect(sessionsReport.sessions).toMatchObject({
      total: 1,
      byStatus: { active: 1, resumed: 0, closed: 0, pruned: 0 },
      checkpoints: 1,
      resumes: 1,
      promotions: 1,
    })

    const all = await analytics("all")
    const allReport = JSON.parse(await fs.readFile((all.metadata as { jsonPath: string }).jsonPath, "utf-8"))
    expect(allReport.runs.total).toBe(1)
    expect(allReport.sessions.total).toBe(1)
  })
})
