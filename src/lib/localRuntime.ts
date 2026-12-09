import { createRunner, type Progress, type RunResult, type Runner } from '@browserrun/sandrun';

/**
 * Slide 5 local execution: JavaScript/TypeScript use a throwaway Web Worker;
 * Python, C, C++ and Java use sandrun's sandboxed browser runtimes.
 */
export interface LocalRunResult {
  stdout: string;
  stderr: string;
  error?: { message: string; line?: number };
  ms: number;
}

export function canRunLocally(language: string) {
  return /^(javascript|js|node|node\.?js|typescript|ts|deno|bun|ecmascript)$/i.test(language.trim());
}

export type OfflineCompilerLanguage = 'python' | 'java' | 'c' | 'cpp';

/** Map Slide 5's language labels to the exact languages supported by sandrun. */
export function resolveOfflineCompilerLanguage(language: string): OfflineCompilerLanguage | null {
  const raw = language.trim().toLowerCase();
  const compact = raw.replace(/[\s_-]+/g, '');

  if ((compact.startsWith('python') && !compact.startsWith('python2')) || compact === 'py') return 'python';
  if (compact === 'java' || compact === 'javase' || /^java\d+$/.test(compact) || compact === 'jdk') return 'java';
  if (raw.includes('c++') || /^(cpp|cc|cxx|cplusplus)$/.test(compact)) return 'cpp';
  if (/^(c|c89|c90|c99|c11|c17|c18|ansic|clanguage)$/.test(compact)) return 'c';
  return null;
}

export function canRunWithOfflineCompiler(language: string): boolean {
  return resolveOfflineCompilerLanguage(language) !== null;
}

let browserCompilerRunner: Runner | null = null;

/** Created lazily; runtime assets download on demand and are browser-cached. */
export function getBrowserCompilerRunner(onProgress?: (progress: Progress) => void): Runner {
  if (!browserCompilerRunner) {
    browserCompilerRunner = createRunner({
      timeoutMs: 10_000,
      loadTimeoutMs: 180_000,
      maxOutputBytes: 65_536,
      python: 'pyodide',
      c: 'clang',
      onProgress,
    });
  }
  return browserCompilerRunner;
}

export async function runWithOfflineCompiler(
  code: string,
  language: string,
  stdin = '',
): Promise<RunResult> {
  const normalizedLanguage = resolveOfflineCompilerLanguage(language);
  if (!normalizedLanguage) throw new Error(`No offline compiler is available for ${language}.`);
  return getBrowserCompilerRunner().run({ language: normalizedLanguage, code, stdin });
}

export interface RuntimeDiagnosticFinding {
  line: number;
  column: number;
  message: string;
  severity: 'error' | 'warning';
  type: string;
  source: string;
}

/** Parse common Python, javac, Clang and runtime traceback locations. */
export function parseRuntimeDiagnostics(
  rawText: string,
  language: string,
  source = 'runtime',
  failed = true,
): RuntimeDiagnosticFinding[] {
  const text = rawText.replace(/\u001b\[[0-9;]*m/g, '').trim();
  if (!text) return [];

  const findings: RuntimeDiagnosticFinding[] = [];
  const add = (line: number, column: number, severity: 'error' | 'warning', message: string, type: string) => {
    const cleanMessage = message.trim();
    if (!cleanMessage || findings.some((item) => item.line === line && item.column === column && item.message === cleanMessage)) return;
    findings.push({ line: Math.max(1, line), column: Math.max(1, column), severity, message: cleanMessage, type, source });
  };

  for (const row of text.split(/\r?\n/)) {
    const clang = row.match(/^(.+?):(\d+):(\d+):\s*(fatal error|error|warning):\s*(.*)$/i);
    if (clang) {
      const severity = /warning/i.test(clang[4]) ? 'warning' : 'error';
      add(Number(clang[2]), Number(clang[3]), severity, clang[5], severity === 'warning' ? 'Compiler Warning' : 'Compiler Error');
      continue;
    }
    const javac = row.match(/^(.+?):(\d+):\s*(error|warning):\s*(.*)$/i);
    if (javac) {
      const severity = javac[3].toLowerCase() === 'warning' ? 'warning' : 'error';
      add(Number(javac[2]), 1, severity, javac[4], severity === 'warning' ? 'Compiler Warning' : 'Compiler Error');
    }
  }

  const pythonTraceLines = [...text.matchAll(/File ["'][^"']*["'], line (\d+)/g)];
  const javaStackLine = [...text.matchAll(/\bat\s+[\w.$]+\([^():]+:(\d+)\)/g)].at(-1)?.[1];
  if (pythonTraceLines.length || javaStackLine) {
    const line = Number(pythonTraceLines.at(-1)?.[1] || javaStackLine || extractErrorLine(text) || 1);
    const rows = text.split(/\r?\n/).map((row) => row.trim()).filter((row) => row && !/^\^+$/.test(row));
    const finalMessage = javaStackLine
      ? rows.find((row) => /(?:Exception|Error)(?::|\s|$)/.test(row)) || rows[0] || 'Execution failed'
      : rows.at(-1) || 'Execution failed';
    const isSyntax = /syntaxerror|indentationerror|expected|parse/i.test(finalMessage);
    add(line, 1, 'error', finalMessage, isSyntax ? 'Syntax Error' : 'Runtime Error');
  }

  if (findings.length === 0 && failed) {
    const lines = extractErrorLine(text) || 1;
    const message = text.split(/\r?\n/).find((row) => row.trim())?.trim() || 'Execution failed';
    add(lines, 1, 'error', message, /syntax|parse|expected|invalid/i.test(message) ? 'Syntax Error' : 'Runtime Error');
  }
  return findings;
}

/** Very small TS → JS stripping (annotations, interfaces, type aliases). */
export function stripTypes(src: string) {
  return src
    .replace(/^\s*(export\s+)?(interface|type)\s+\w+[^{=]*(=[^;]*;|\{[\s\S]*?^\})/gm, '')
    .replace(/(\(|,)\s*(\w+)\??\s*:\s*[\w<>\[\]|&. ]+(?=[,)=])/g, '$1$2')
    .replace(/\)\s*:\s*[\w<>\[\]|&. ]+\s*(?=\{|=>)/g, ') ')
    .replace(/\b(let|const|var)\s+(\w+)\s*:\s*[\w<>\[\]|&. ]+?(?=\s*[=;])/g, '$1 $2')
    .replace(/\s+as\s+[\w<>\[\]|&.]+/g, '');
}

/** Extract a 1-based source line from a runtime error text (any language). */
export function extractErrorLine(text: string): number | undefined {
  const m = text.match(/(?:line|:)\s*(\d+)(?::\d+)?/i);
  const n = m ? Number(m[1]) : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function runLocally(code: string, language: string, stdin = '', timeoutMs = 3000): Promise<LocalRunResult> {
  const js = /^(typescript|ts|deno|bun)$/i.test(language.trim()) ? stripTypes(code) : code;
  const workerSrc = `
    const out=[],err=[];const f=a=>a.map(x=>typeof x==='object'?(()=>{try{return JSON.stringify(x)}catch{return String(x)}})():String(x)).join(' ');
    console.log=console.info=console.debug=(...a)=>out.push(f(a));
    console.error=console.warn=(...a)=>err.push(f(a));
    const __in=${JSON.stringify(stdin)}.split('\\n');let __i=0;self.prompt=()=>__in[__i++]??'';
    self.onmessage=async(e)=>{try{await (new Function(e.data))();postMessage({out,err})}
    catch(x){const m=String(x&&x.stack||x);const l=m.match(/<anonymous>:(\\d+):\\d+/);postMessage({out,err,error:{message:String(x&&x.message||x),line:l?Number(l[1])-2:undefined}})}};`;
  const url = URL.createObjectURL(new Blob([workerSrc], { type: 'text/javascript' }));
  const worker = new Worker(url);
  const started = performance.now();
  return new Promise((resolve) => {
    const done = (r: Omit<LocalRunResult, 'ms'>) => {
      worker.terminate(); URL.revokeObjectURL(url);
      resolve({ ...r, ms: performance.now() - started });
    };
    const timer = setTimeout(() => done({ stdout: '', stderr: '', error: { message: `Time limit exceeded (${timeoutMs}ms) — possible infinite loop` } }), timeoutMs);
    worker.onmessage = (e) => {
      clearTimeout(timer);
      const { out, err, error } = e.data;
      done({ stdout: out.join('\n'), stderr: err.join('\n'), error });
    };
    worker.onerror = (e) => { clearTimeout(timer); e.preventDefault(); done({ stdout: '', stderr: '', error: { message: e.message, line: e.lineno ? e.lineno - 2 : undefined } }); };
    worker.postMessage(js);
  });
}
