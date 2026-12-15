export const DEFAULT_CONTEXT_TOKEN_BUDGET = 12000
export const CHARS_PER_TOKEN = 4

export interface LabContextContributor {
  label: string
  chars: number
}

export interface LabContextCost {
  chars: number
  bytes: number
  estimatedTokens: number
  largest: LabContextContributor | null
}

// Estimates the context cost of a string with the common four characters per token rule.
export function estimateContextTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN)
}

// Splits command output on blank lines and labels each section by its first line.
function contextContributors(output: string): LabContextContributor[] {
  const sections = output
    .split(/\n{2,}/)
    .map((section) => section.trim())
    .filter((section) => section !== "")
  const contributors = sections.map((section) => {
    const firstLine = section.split(/\r?\n/, 1)[0] ?? ""
    const label = firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine
    return { label, chars: section.length }
  })
  return contributors.sort((a, b) => b.chars - a.chars)
}

// Measures what a command hands back to the agent, which is the context the agent actually reads.
export function measureContextCost(output: string): LabContextCost {
  const contributors = contextContributors(output)
  return {
    chars: output.length,
    bytes: Buffer.byteLength(output, "utf-8"),
    estimatedTokens: estimateContextTokens(output),
    largest: contributors[0] ?? null,
  }
}

// Builds the loud refusal so a command never floods the context and names what grew the most.
export function formatContextBudgetExceeded(cost: LabContextCost, limitTokens: number, policyPath: string): string {
  const largest = cost.largest ? `"${cost.largest.label}" with ${cost.largest.chars} chars` : "the full command output"
  return [
    `Lab context budget exceeded: this command would return ${cost.estimatedTokens} estimated tokens (${cost.chars} chars, ${cost.bytes} bytes) and the cap is ${limitTokens} tokens.`,
    `Largest contributor: ${largest}.`,
    `Raise contextTokenBudget in ${policyPath} or narrow the command.`,
  ].join("\n")
}
