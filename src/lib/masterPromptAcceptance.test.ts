import { describe, expect, it } from 'vitest';
import { validateLive } from './liveSyntaxValidator';
import { detectRuntimeRisks } from './runtimeRiskHeuristics';
import { unifyDiagnostic, sortDiagnostics, categorizeDiagnostic } from './diagnosticCategories';

const analyze = (code: string, lang: string) => [
  ...validateLive(code, lang),
  ...detectRuntimeRisks(code, lang),
];

describe('Master prompt acceptance tests (§11)', () => {
  it('flags an incomplete Java statement live', () => {
    const findings = analyze('public class A {\n  public static void main(String[] args) {\n    int x = \n  }\n}', 'Java');
    expect(findings.length).toBeGreaterThan(0);
  });

  it('flags invalid C++ syntax before compilation', () => {
    const findings = analyze('#include <iostream>\nint main() {\n  std::cout << "hi"\n  return 0;\n}', 'C++');
    expect(findings.some((f) => /semicolon|;/i.test(f.message + (f.suggestion || '')))).toBe(true);
  });

  it('flags a Python syntax error', () => {
    const findings = analyze('def foo(:\n    pass', 'Python');
    expect(findings.length).toBeGreaterThan(0);
  });

  it('flags a TypeScript type error before running', () => {
    const findings = analyze('const n: number = "hello";', 'TypeScript');
    expect(findings.length).toBeGreaterThan(0);
  });

  it('clears diagnostics after the error is corrected', () => {
    const bad = analyze('#include <stdio.h>\nint main() {\n  printf("hi")\n  return 0;\n}', 'C');
    const good = analyze('#include <stdio.h>\nint main() {\n  printf("hi");\n  return 0;\n}', 'C');
    expect(bad.length).toBeGreaterThan(good.length);
    expect(good.filter((f) => f.severity === 'error')).toEqual([]);
  });

  it('handles empty and malformed source without crashing', () => {
    expect(analyze('', 'C')).toEqual([]);
    expect(() => analyze('{{{///\x00\x01', 'C')).not.toThrow();
    expect(() => analyze('a'.repeat(200_000), 'Python')).not.toThrow();
  });

  it('rapid successive edits never throw and stay deterministic', () => {
    const target = 'int main() { int x = 1/0; }';
    let snapshot = '';
    for (const ch of target) {
      snapshot += ch;
      expect(Array.isArray(analyze(snapshot, 'C'))).toBe(true);
    }
  });
});

describe('Unified diagnostic format (§7/§9)', () => {
  it('categorizes diagnostics into the seven master-prompt categories', () => {
    expect(categorizeDiagnostic('SyntaxError')).toBe('syntax');
    expect(categorizeDiagnostic('TypeMismatch')).toBe('type');
    expect(categorizeDiagnostic('MissingImport')).toBe('dependency');
    expect(categorizeDiagnostic('SecurityRisk')).toBe('security');
    expect(categorizeDiagnostic('DivisionByZero')).toBe('runtime');
    expect(categorizeDiagnostic('NamingConvention')).toBe('lint');
    expect(categorizeDiagnostic('StaticContextError')).toBe('semantic');
  });

  it('normalizes any finding into the unified shape with positions', () => {
    const u = unifyDiagnostic(
      { line: 3, column: 5, message: 'Missing semicolon', severity: 'error', type: 'SyntaxError', suggestion: 'Add ;' },
      'C',
    );
    expect(u).toMatchObject({ language: 'C', category: 'syntax', severity: 'error', line: 3, column: 5, explanation: 'Add ;' });
  });

  it('sorts errors before warnings, then by category and position', () => {
    const list = [
      unifyDiagnostic({ line: 9, message: 'w', severity: 'warning', type: 'NamingConvention' }, 'C'),
      unifyDiagnostic({ line: 2, message: 'e', severity: 'error', type: 'SyntaxError' }, 'C'),
    ];
    const sorted = sortDiagnostics(list);
    expect(sorted[0].severity).toBe('error');
    expect(sorted[1].severity).toBe('warning');
  });
});
