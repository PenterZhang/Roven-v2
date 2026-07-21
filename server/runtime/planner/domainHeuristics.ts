/**
 * Domain heuristics are weak routing hints, not code facts or contracts.
 *
 * Keep domain-specific vocabulary here instead of embedding it into generic
 * planner/reasoning prompts. These helpers may help choose an investigation
 * path, but they must never close semantic/contract gaps by themselves.
 */

const SEMANTIC_ABBREVIATIONS = new Set([
  'TIR', 'TAR', 'TBR', 'GMI', 'BMI', 'A1C', 'HBA1C',
])

export function isKnownSemanticAbbreviation(baseName: string): boolean {
  return SEMANTIC_ABBREVIATIONS.has(baseName.toUpperCase())
}

export function normalizeDomainUnitText(text: string): string {
  return text
    .replace(/mg\s*\/?\s*d[lL]/gi, 'mg/dL')
    .replace(/mmol\s*\/\s*l/gi, 'mmol/L')
}

export function looksLikeUnitExpression(text: string): boolean {
  return /unit|mmol|mg\/?d?l/i.test(text)
}

export function looksLikeUnitValueMismatchHint(message: string): boolean {
  return /单位/.test(message) && /(mmol|mg\/?d?l|大单位|小数|几百|几十|十几)/i.test(message)
}

export function buildUnitValueHeuristicExpectations(message: string): string[] {
  const expectations: string[] = []
  if (/小数|十几/.test(message) && /mmol/i.test(message)) {
    expectations.push('小数/十几量级应对应 mmol/L')
  }
  if (/(大数|几十|几百|大单位)/.test(message) && /mg/i.test(message)) {
    expectations.push('几十/几百量级应对应 mg/dL')
  }
  return expectations
}
