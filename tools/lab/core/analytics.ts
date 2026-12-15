import fs from "node:fs/promises"
import path from "node:path"
import type { LabBaseline } from "./baseline"
import { compareRunToBaseline, readBaseline } from "./baseline"
import type { LabAuditRecord } from "./audit"
import { readLabAudit } from "./audit"
import { measureContextCost } from "./budget"
import { writeJsonAtomic, writeTextAtomic } from "./fs"
import { labPaths } from "./home"
import { isRunDirectory, listSandboxes, readRunSummaryFresh, sandboxReportDir } from "./registry"
import { formatDuration, formatRunSummary } from "./report"
import { listSessions } from "./session"
import type { LabFlakeResult, LabRunSummary, LabSelection, LabSessionStatus } from "./types"

export type LabAnalyticsScope = "run" | "session" | "all"

export interface LabAnalyticsFailure {
  file: string
  name: string
  count: number
}

export interface LabAnalyticsRegression {
  runId: string
  sandboxId: string
  adapter: string
  selection: LabSelection
  regressions: string[]
}

export interface LabAnalyticsTask {
  taskId: string
  runs: number
  firstStatus: LabRunSummary["status"]
  lastStatus: LabRunSummary["status"]
  recovered: boolean
  firstStartedAt: string
  lastFinishedAt: string
}

export interface LabAnalyticsSelection {
  adapter: string
  selection: LabSelection
  runs: number
  passed: number
  failed: number
  averageDurationMs: number
}

export interface LabAnalyticsRunSection {
  total: number
  byStatus: { passed: number; failed: number; error: number }
  duration: { totalMs: number; averageMs: number; maxMs: number }
  failures: { runs: number; tests: number; top: LabAnalyticsFailure[] }
  flakes: {
    runs: number
    total: number
    byClassification: Record<LabFlakeResult["classification"], number>
  }
  retries: number
  regressions: { runs: number; items: LabAnalyticsRegression[] }
  cost: {
    estimatedTokens: number
    averageTokens: number
    largest: { runId: string; estimatedTokens: number } | null
  }
  selections: LabAnalyticsSelection[]
  tasks: LabAnalyticsTask[]
}

export interface LabAnalyticsSessionSection {
  total: number
  byStatus: Record<LabSessionStatus, number>
  checkpoints: number
  resumes: number
  promotions: number
}

export interface LabAnalyticsReport {
  version: 1
  scope: LabAnalyticsScope
  generatedAt: string
  runs: LabAnalyticsRunSection
  sessions: LabAnalyticsSessionSection
}

function emptyRunSection(): LabAnalyticsRunSection {
  return {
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
  }
}

function emptySessionSection(): LabAnalyticsSessionSection {
  return {
    total: 0,
    byStatus: { active: 0, resumed: 0, closed: 0, pruned: 0 },
    checkpoints: 0,
    resumes: 0,
    promotions: 0,
  }
}

function selectionKey(summary: LabRunSummary): string {
  return `${summary.adapter}|${summary.selection.category ?? ""}|${summary.selection.profile ?? ""}`
}

// Reads every run directory under one sandbox so analytics sees the files on disk right now.
async function sandboxSummaries(projectRoot: string, sandboxId: string): Promise<LabRunSummary[]> {
  const directory = path.join(sandboxReportDir(projectRoot, sandboxId), "runs")
  let entries: string[]
  try {
    entries = await fs.readdir(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
  const summaries: LabRunSummary[] = []
  for (const entry of entries) {
    if (!(await isRunDirectory(directory, entry))) continue
    const summary = await readRunSummaryFresh(projectRoot, sandboxId, entry)
    if (summary) summaries.push(summary)
  }
  return summaries
}

export async function collectRunAnalytics(projectRoot: string): Promise<LabAnalyticsRunSection> {
  const section = emptyRunSection()
  const summaries: LabRunSummary[] = []
  for (const sandbox of await listSandboxes(projectRoot)) {
    summaries.push(...(await sandboxSummaries(projectRoot, sandbox.id)))
  }
  summaries.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.runId.localeCompare(b.runId))

  const failures = new Map<string, LabAnalyticsFailure>()
  const selections = new Map<string, { adapter: string; selection: LabSelection; runs: number; passed: number; failed: number; durationMs: number }>()
  const tasks = new Map<string, LabRunSummary[]>()
  const baselines = new Map<string, LabBaseline | null>()
  let largestCost = 0
  let largestRunId: string | null = null

  for (const summary of summaries) {
    section.total += 1
    section.byStatus[summary.status] += 1
    section.duration.totalMs += summary.durationMs
    section.duration.maxMs = Math.max(section.duration.maxMs, summary.durationMs)

    if (summary.totals.failed > 0) {
      section.failures.runs += 1
      section.failures.tests += summary.totals.failed
    }
    for (const failure of summary.totals.failures ?? []) {
      const key = `${failure.file} :: ${failure.name}`
      const current = failures.get(key)
      if (current) current.count += 1
      else failures.set(key, { file: failure.file, name: failure.name, count: 1 })
    }

    for (const flake of summary.flakes ?? []) {
      section.flakes.total += 1
      section.flakes.byClassification[flake.classification] += 1
      section.retries += flake.attempts.length
    }
    if ((summary.flakes ?? []).length > 0) section.flakes.runs += 1

    const tokens = measureContextCost(formatRunSummary(summary)).estimatedTokens
    section.cost.estimatedTokens += tokens
    if (tokens > largestCost) {
      largestCost = tokens
      largestRunId = summary.runId
    }

    const key = selectionKey(summary)
    let selection = selections.get(key)
    if (!selection) {
      selection = { adapter: summary.adapter, selection: summary.selection, runs: 0, passed: 0, failed: 0, durationMs: 0 }
      selections.set(key, selection)
    }
    selection.runs += 1
    selection.durationMs += summary.durationMs
    if (summary.status === "passed") selection.passed += 1
    if (summary.status === "failed") selection.failed += 1

    if (!baselines.has(key)) baselines.set(key, await readBaseline(projectRoot, summary.adapter, summary.selection))
    const baseline = baselines.get(key)
    if (baseline) {
      const comparison = compareRunToBaseline(summary, baseline)
      if (comparison.status === "regressed") {
        section.regressions.items.push({
          runId: summary.runId,
          sandboxId: summary.sandboxId,
          adapter: summary.adapter,
          selection: summary.selection,
          regressions: comparison.regressions,
        })
      }
    }

    if (summary.taskId) {
      const group = tasks.get(summary.taskId) ?? []
      group.push(summary)
      tasks.set(summary.taskId, group)
    }
  }

  section.duration.averageMs = section.total > 0 ? Math.round(section.duration.totalMs / section.total) : 0
  section.failures.top = [...failures.values()]
    .sort((a, b) => b.count - a.count || a.file.localeCompare(b.file) || a.name.localeCompare(b.name))
    .slice(0, 10)
  section.regressions.runs = section.regressions.items.length
  section.cost.averageTokens = section.total > 0 ? Math.round(section.cost.estimatedTokens / section.total) : 0
  section.cost.largest = largestRunId ? { runId: largestRunId, estimatedTokens: largestCost } : null
  section.selections = [...selections.values()]
    .map((entry) => ({
      adapter: entry.adapter,
      selection: entry.selection,
      runs: entry.runs,
      passed: entry.passed,
      failed: entry.failed,
      averageDurationMs: Math.round(entry.durationMs / entry.runs),
    }))
    .sort((a, b) => `${a.adapter}${a.selection.category ?? a.selection.profile ?? ""}`.localeCompare(`${b.adapter}${b.selection.category ?? b.selection.profile ?? ""}`))
  section.tasks = [...tasks.entries()]
    .map(([taskId, group]) => {
      group.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.runId.localeCompare(b.runId))
      const first = group[0]
      const last = group[group.length - 1]
      return {
        taskId,
        runs: group.length,
        firstStatus: first.status,
        lastStatus: last.status,
        recovered: first.status !== "passed" && last.status === "passed",
        firstStartedAt: first.startedAt,
        lastFinishedAt: last.finishedAt,
      }
    })
    .sort((a, b) => a.firstStartedAt.localeCompare(b.firstStartedAt) || a.taskId.localeCompare(b.taskId))

  return section
}

export async function collectSessionAnalytics(projectRoot: string): Promise<LabAnalyticsSessionSection> {
  const section = emptySessionSection()
  for (const session of await listSessions(projectRoot)) {
    section.total += 1
    section.byStatus[session.status] += 1
    section.checkpoints += session.checkpointCount
  }
  const audit: LabAuditRecord[] = await readLabAudit(projectRoot)
  section.resumes = audit.filter((record) => record.kind === "lab_resume").length
  section.promotions = audit.filter((record) => record.kind === "lab_promoted").length
  return section
}

export async function buildAnalytics(projectRoot: string, scope: LabAnalyticsScope): Promise<LabAnalyticsReport> {
  return {
    version: 1,
    scope,
    generatedAt: new Date().toISOString(),
    runs: scope === "session" ? emptyRunSection() : await collectRunAnalytics(projectRoot),
    sessions: scope === "run" ? emptySessionSection() : await collectSessionAnalytics(projectRoot),
  }
}

export function analyticsDir(projectRoot: string): string {
  return path.join(labPaths(projectRoot).reports, "analytics")
}

export function analyticsJsonPath(projectRoot: string, scope: LabAnalyticsScope): string {
  return path.join(analyticsDir(projectRoot), `analytics-${scope}.json`)
}

export function analyticsMarkdownPath(projectRoot: string, scope: LabAnalyticsScope): string {
  return path.join(analyticsDir(projectRoot), `analytics-${scope}.md`)
}

export async function writeAnalyticsReport(projectRoot: string, report: LabAnalyticsReport): Promise<{ jsonPath: string; markdownPath: string }> {
  const jsonPath = analyticsJsonPath(projectRoot, report.scope)
  const markdownPath = analyticsMarkdownPath(projectRoot, report.scope)
  await writeJsonAtomic(jsonPath, report)
  await writeTextAtomic(markdownPath, analyticsMarkdown(report))
  return { jsonPath, markdownPath }
}

function taskLine(task: LabAnalyticsTask): string {
  const recovered = task.recovered ? " recovered" : ""
  return `- ${task.taskId}: ${task.runs} run(s), ${task.firstStatus} to ${task.lastStatus}${recovered}`
}

function selectionLine(selection: LabAnalyticsSelection): string {
  const label = selection.selection.profile ? `profile ${selection.selection.profile}` : `category ${selection.selection.category ?? "all"}`
  return `- ${selection.adapter} ${label}: ${selection.runs} run(s), ${selection.passed} passed, ${selection.failed} failed, ${formatDuration(selection.averageDurationMs)} average`
}

export function analyticsMarkdown(report: LabAnalyticsReport): string {
  const lines = [
    "# Lab Analytics",
    "",
    `Scope: **${report.scope}**`,
    "",
    `Generated: ${report.generatedAt}`,
    "",
    "## Runs",
    "",
    `Total: ${report.runs.total} | Passed: ${report.runs.byStatus.passed} | Failed: ${report.runs.byStatus.failed} | Error: ${report.runs.byStatus.error}`,
    `Duration total: ${formatDuration(report.runs.duration.totalMs)} | Average: ${formatDuration(report.runs.duration.averageMs)} | Max: ${formatDuration(report.runs.duration.maxMs)}`,
    `Failures: ${report.runs.failures.runs} run(s), ${report.runs.failures.tests} test(s)`,
    `Flakes: ${report.runs.flakes.total} in ${report.runs.flakes.runs} run(s) | Retries: ${report.runs.retries}`,
    `Regressions: ${report.runs.regressions.runs}`,
    `Cost: ${report.runs.cost.estimatedTokens} estimated tokens | Average: ${report.runs.cost.averageTokens}`,
    `Largest run cost: ${report.runs.cost.largest ? `${report.runs.cost.largest.runId} (${report.runs.cost.largest.estimatedTokens} tokens)` : "none"}`,
    "",
  ]

  if (report.runs.failures.top.length > 0) {
    lines.push("## Top failures", "")
    lines.push(...report.runs.failures.top.map((failure) => `- ${failure.file} :: ${failure.name} (${failure.count})`))
    lines.push("")
  }
  if (report.runs.regressions.items.length > 0) {
    lines.push("## Regressions", "")
    for (const item of report.runs.regressions.items) {
      lines.push(`- ${item.runId}: ${item.regressions.join("; ")}`)
    }
    lines.push("")
  }
  if (report.runs.selections.length > 0) {
    lines.push("## Selections", "")
    lines.push(...report.runs.selections.map(selectionLine))
    lines.push("")
  }
  if (report.runs.tasks.length > 0) {
    lines.push("## Tasks", "")
    lines.push(...report.runs.tasks.map(taskLine))
    lines.push("")
  }

  lines.push(
    "## Sessions",
    "",
    `Total: ${report.sessions.total} | Active: ${report.sessions.byStatus.active} | Resumed: ${report.sessions.byStatus.resumed} | Closed: ${report.sessions.byStatus.closed} | Pruned: ${report.sessions.byStatus.pruned}`,
    `Checkpoints: ${report.sessions.checkpoints} | Resumes: ${report.sessions.resumes} | Promotions: ${report.sessions.promotions}`,
    "",
  )
  return lines.join("\n")
}
