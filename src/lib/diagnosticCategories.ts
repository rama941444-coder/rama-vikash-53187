/**
 * Slide 5 only — unified diagnostic format (master prompt §7/§9).
 *
 * Normalizes every analyzer's finding (LSP, tree-sitter AST, semgrep rules,
 * runtime heuristics, AI) into one shared shape with a stable category so the
 * Problems panel can group and label diagnostics consistently.
 */

export type DiagnosticCategory =
  | 'syntax'
  | 'semantic'
  | 'type'
  | 'lint'
  | 'security'
  | 'dependency'
  | 'runtime';

export interface UnifiedDiagnostic {
  language: string;
  source: string;
  code?: string;
  severity: 'error' | 'warning' | 'info';
  category: DiagnosticCategory;
  message: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
  explanation?: string;
  fix?: string;
  version?: number;
}

const CATEGORY_BY_TYPE: Array<[RegExp, DiagnosticCategory]> = [
  [/syntax|unterminated|unmatched|bracket|paren|brace|indent|semicolon|token|parse/i, 'syntax'],
  [/type|mismatch|incompatible|cast|conversion/i, 'type'],
  [/import|include|module|package|dependency|unresolved|require/i, 'dependency'],
  [/secur|inject|xss|eval|password|secret|vulnerab/i, 'security'],
  [/runtime|null|undefined|zero|overflow|underflow|bounds|leak|unreachable|recursion/i, 'runtime'],
  [/lint|style|naming|unused|convention|case[- ]?sensitiv/i, 'lint'],
  [/semantic|static|override|inherit|access|abstract|final|declar/i, 'semantic'],
];

export function categorizeDiagnostic(type: string, message = ''): DiagnosticCategory {
  for (const [re, cat] of CATEGORY_BY_TYPE) {
    if (re.test(type) || re.test(message)) return cat;
  }
  return 'semantic';
}

export const CATEGORY_LABELS: Record<DiagnosticCategory, string> = {
  syntax: 'Syntax',
  semantic: 'Semantic',
  type: 'Type',
  lint: 'Lint',
  security: 'Security',
  dependency: 'Dependency',
  runtime: 'Runtime',
};

export const CATEGORY_ORDER: DiagnosticCategory[] = [
  'syntax', 'type', 'semantic', 'dependency', 'runtime', 'security', 'lint',
];

/** Normalize any analyzer finding into the unified format. */
export function unifyDiagnostic(raw: {
  line?: number;
  column?: number;
  endLine?: number;
  endColumn?: number;
  message?: string;
  severity?: string;
  type?: string;
  suggestion?: string;
  correctCode?: string;
  source?: string;
}, language: string, version?: number): UnifiedDiagnostic {
  const message = String(raw.message || 'Diagnostic');
  const type = String(raw.type || 'Diagnostic');
  return {
    language,
    source: raw.source || 'local rules',
    severity: raw.severity === 'warning' ? 'warning' : raw.severity === 'info' ? 'info' : 'error',
    category: categorizeDiagnostic(type, message),
    message,
    line: Math.max(1, Number(raw.line) || 1),
    column: Math.max(1, Number(raw.column) || 1),
    endLine: raw.endLine,
    endColumn: raw.endColumn,
    explanation: raw.suggestion,
    fix: raw.correctCode,
    version,
  };
}

/** Sort: errors first, then by category order, then by position. */
export function sortDiagnostics(list: UnifiedDiagnostic[]): UnifiedDiagnostic[] {
  const sevRank = { error: 0, warning: 1, info: 2 } as const;
  return [...list].sort((a, b) =>
    sevRank[a.severity] - sevRank[b.severity]
    || CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category)
    || a.line - b.line
    || a.column - b.column,
  );
}
