/**
 * Lightweight unified-diff detector.
 *
 * DiffEngine can parse both fenced ```diff blocks and bare unified diffs.
 * Callers should use the same broad trigger; otherwise a bare diff can stream
 * as plain assistant text and never become an ActionProposal.
 */
export function containsUnifiedDiff(text: string): boolean {
  const normalized = text.replace(/^\s*>\s?/gm, '')

  return (
    normalized.includes('```diff') ||
    /^---\s+[^\n]+\n\+\+\+\s+[^\n]+\n@@/m.test(normalized) ||
    /^diff --git\s+/m.test(normalized)
  )
}
