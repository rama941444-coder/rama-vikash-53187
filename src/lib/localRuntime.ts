/**
 * Slide 5 only — offline in-browser runtime for JavaScript (and type-stripped
 * TypeScript). Runs in a throwaway Web Worker with a time limit, capturing
 * stdout (console.log/info) and stderr (console.error/warn + uncaught errors).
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
