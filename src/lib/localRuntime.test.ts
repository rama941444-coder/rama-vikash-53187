import { describe, expect, it } from 'vitest';
import {
  canRunWithOfflineCompiler,
  parseRuntimeDiagnostics,
  resolveOfflineCompilerLanguage,
} from './localRuntime';

describe('Slide 5 offline compiler routing', () => {
  it.each([
    ['Python', 'python'],
    ['Python NumPy', 'python'],
    ['Java', 'java'],
    ['Java 17', 'java'],
    ['C', 'c'],
    ['C++', 'cpp'],
    ['Arduino C++', 'cpp'],
  ])('routes %s to its local runtime', (label, expected) => {
    expect(resolveOfflineCompilerLanguage(label)).toBe(expected);
    expect(canRunWithOfflineCompiler(label)).toBe(true);
  });

  it('does not route JavaScript, C# or Python 2 to an incompatible compiler', () => {
    expect(resolveOfflineCompilerLanguage('JavaScript')).toBeNull();
    expect(resolveOfflineCompilerLanguage('C#')).toBeNull();
    expect(resolveOfflineCompilerLanguage('Python2')).toBeNull();
  });
});

describe('Slide 5 compiler diagnostics', () => {
  it('extracts Clang C++ line and column errors', () => {
    expect(parseRuntimeDiagnostics('main.cpp:4:9: error: expected \' ; \'', 'C++', 'runtime (cpp)')).toMatchObject([
      { line: 4, column: 9, severity: 'error', source: 'runtime (cpp)' },
    ]);
  });

  it('extracts javac line errors', () => {
    expect(parseRuntimeDiagnostics('Main.java:6: error: cannot find symbol', 'Java')).toMatchObject([
      { line: 6, column: 1, message: 'cannot find symbol', severity: 'error' },
    ]);
  });

  it('extracts Python traceback lines', () => {
    const findings = parseRuntimeDiagnostics(
      'Traceback (most recent call last):\n  File "<exec>", line 3, in <module>\nZeroDivisionError: division by zero',
      'Python',
    );
    expect(findings).toMatchObject([{ line: 3, message: 'ZeroDivisionError: division by zero', type: 'Runtime Error' }]);
  });

  it('does not create errors from ordinary successful stderr text', () => {
    expect(parseRuntimeDiagnostics('logging to stderr', 'Python', 'runtime (pyodide)', false)).toEqual([]);
  });
});