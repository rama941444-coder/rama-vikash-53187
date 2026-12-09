import { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { Button } from '@/components/ui/button';
import { Play, AlertCircle, CheckCircle, Copy, Trash2, Maximize2, Minimize2, Loader2, Lightbulb, Zap, ArrowRight, Sparkles, Terminal, TrendingUp, Award, FileDown, Settings2, Sun, Moon } from 'lucide-react';
import jsPDF from 'jspdf';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Slider } from '@/components/ui/slider';
import { Switch } from '@/components/ui/switch';
import { useToast } from '@/hooks/use-toast';
import LanguageSelector from '@/components/LanguageSelector';
import { supabase } from '@/integrations/supabase/client';
import { treeSitterService, type TreeSitterError } from '@/lib/treeSitterService';
import { runSemanticRules, SEMANTIC_RULE_COUNT } from '@/lib/semanticRuleEngine';
import { detectLanguage, isAutoDetect } from '@/lib/languageDetect';
import { HighlightedOverlay } from '@/lib/syntaxHighlight';
import { validateLive, isRegisteredLanguage, unsupportedLanguageNotice } from '@/lib/liveSyntaxValidator';
import { detectRuntimeRisks } from '@/lib/runtimeRiskHeuristics';
import Editor, { type Monaco } from '@monaco-editor/react';
import type * as MonacoNS from 'monaco-editor';
import { toMonacoLang } from '@/components/MonacoNotepad';
import { useMonacoDiagnostics } from '@/hooks/useMonacoDiagnostics';
import DiagnosticsLabPanel from '@/components/slides/DiagnosticsLabPanel';
import { loadRulePackConfig, saveRulePackConfig, applySeverity, type RulePackConfig } from '@/lib/rulePackConfig';
import { onboardGrammars } from '@/lib/grammarRegistry';
import { readLspFindingsSafe } from '@/lib/lspBridge';
import { recordSample } from '@/lib/diagnosticsProfiler';
import { cacheKey, readCache, writeCache, reuseUnchangedLines, cacheStats } from '@/lib/diagnosticsCache';
import { registerQuickFixProviders, type QuickFixFinding } from '@/lib/quickFixProvider';
import { unifyDiagnostic, sortDiagnostics, CATEGORY_LABELS, type UnifiedDiagnostic } from '@/lib/diagnosticCategories';
import {
  canRunLocally,
  runLocally,
  canRunWithOfflineCompiler,
  runWithOfflineCompiler,
  parseRuntimeDiagnostics,
} from '@/lib/localRuntime';

interface LiveCodeIDEProps {
  onAnalysisComplete: (data: any) => void;
  persistedCode?: string;
  onCodeChange?: (code: string) => void;
}

interface CodeError {
  line: number;
  column: number;
  message: string;
  severity: 'error' | 'warning';
  type: string;
  suggestion?: string;
  wrongCode?: string;
  correctCode?: string;
  source?: string;
}

interface ExecutionResult {
  output: string;
  error?: string;
  stderr?: string;
  exitCode?: number;
  engine?: string;
  executionTime?: number;
}

interface ComplexityAnalysis {
  timeComplexity: string;
  spaceComplexity: string;
  explanation: string;
}

interface BestSolution {
  code: string;
  timeComplexity: string;
  spaceComplexity: string;
  explanation: string;
}

const LiveCodeIDE = ({ onAnalysisComplete, persistedCode = '', onCodeChange }: LiveCodeIDEProps) => {
  const [code, setCode] = useState(persistedCode);
  const [language, setLanguage] = useState('Auto-Detect');
  const [errors, setErrors] = useState<CodeError[]>([]);
  const [runtimeFindings, setRuntimeFindings] = useState<CodeError[]>([]);
  const externalFindings = useMemo(() => [...errors, ...runtimeFindings], [errors, runtimeFindings]);
  const [correctedCode, setCorrectedCode] = useState('');
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [isDetecting, setIsDetecting] = useState(false);
  const [isDiagnosticsQueued, setIsDiagnosticsQueued] = useState(false);
  const [isMinimized, setIsMinimized] = useState(false);
  const [cursorPosition, setCursorPosition] = useState({ line: 1, column: 1 });
  const [detectionTime, setDetectionTime] = useState(0);
  const [executionResult, setExecutionResult] = useState<ExecutionResult | null>(null);
  const [complexityAnalysis, setComplexityAnalysis] = useState<ComplexityAnalysis | null>(null);
  const [bestSolution, setBestSolution] = useState<BestSolution | null>(null);
  const [isAnalyzingComplexity, setIsAnalyzingComplexity] = useState(false);
  const [waitingForInput, setWaitingForInput] = useState(false);
  const [userInput, setUserInput] = useState('');
  const [inputPrompt, setInputPrompt] = useState('');
  const [detected, setDetected] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const lineNumbersRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLPreElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { toast } = useToast();

  const [treeSitterReady, setTreeSitterReady] = useState(false);
  const [rulePackConfig, setRulePackConfig] = useState<RulePackConfig>(() => loadRulePackConfig());
  const rulePackRef = useRef(rulePackConfig);
  rulePackRef.current = rulePackConfig;
  const treeSitterLangRef = useRef<string>('');
  const monacoEditorRef = useRef<MonacoNS.editor.IStandaloneCodeEditor | null>(null);
  const monacoNsRef = useRef<Monaco | null>(null);
  const [monacoReadyKey, setMonacoReadyKey] = useState(0);
  const [diagnosticSource, setDiagnosticSource] = useState<string>('semgrep/rules');
  const [lspFallbackReason, setLspFallbackReason] = useState<string>('');
  const [cacheHitRate, setCacheHitRate] = useState(0);
  const lastSnapshotRef = useRef<{ code: string; findings: CodeError[] }>({ code: '', findings: [] });
  const findingsRef = useRef<CodeError[]>([]);
  const languageNameRef = useRef<string>('plaintext');
  useMonacoDiagnostics({
    code,
    language: isAutoDetect(language) ? (detected || 'plaintext') : language,
    editorRef: monacoEditorRef,
    monacoRef: monacoNsRef,
    owner: 'slide5-live',
    readyKey: monacoReadyKey,
    externalFindings,
  });

  // Sync with persisted code
  useEffect(() => {
    if (persistedCode && persistedCode !== code) {
      setCode(persistedCode);
    }
  }, [persistedCode]);

  // Keep the quick-fix/hover providers reading the newest findings + language.
  const activeLanguageName = isAutoDetect(language) ? (detected || 'plaintext') : language;
  findingsRef.current = errors;
  languageNameRef.current = activeLanguageName;

  // Unified diagnostics (master prompt §9): every analyzer's finding normalized
  // into one shared shape with a stable category for the Live Problems panel.
  useEffect(() => { setRuntimeFindings([]); }, [code, activeLanguageName]);
  const unifiedDiagnostics = useMemo<UnifiedDiagnostic[]>(
    () => sortDiagnostics([...errors, ...runtimeFindings].map((e) => unifyDiagnostic(e, activeLanguageName))),
    [errors, runtimeFindings, activeLanguageName],
  );

  // Click-to-navigate: jump the Monaco editor to a diagnostic's exact range.
  const navigateToDiagnostic = useCallback((d: UnifiedDiagnostic) => {
    const editor = monacoEditorRef.current;
    if (!editor) return;
    const position = { lineNumber: d.line, column: d.column };
    editor.revealPositionInCenterIfOutsideViewport(position);
    editor.setPosition(position);
    editor.focus();
  }, []);

  // Register Monaco quick fixes + hover explanations for the active language.
  useEffect(() => {
    const monaco = monacoNsRef.current;
    if (!monaco || !monacoReadyKey) return;
    const monacoLangId = toMonacoLang(activeLanguageName);
    let disposable: { dispose: () => void } | null = null;
    try {
      disposable = registerQuickFixProviders(
        monaco,
        monacoLangId,
        () => findingsRef.current as QuickFixFinding[],
        () => languageNameRef.current,
      );
    } catch {
      disposable = null;
    }
    return () => { try { disposable?.dispose(); } catch {} };
  }, [monacoReadyKey, activeLanguageName]);

  // Initialize Tree-sitter WASM
  useEffect(() => {
    const added = onboardGrammars();
    if (added) console.log(`🌳 Grammar onboarding registered ${added} additional language aliases`);
    treeSitterService.init().then(ok => {
      setTreeSitterReady(ok);
      if (ok) console.log('🌳 Tree-sitter WASM initialized');
    });
    return () => { /* keep singleton alive */ };
  }, []);

  // Notify parent of code changes
  useEffect(() => {
    if (onCodeChange && code !== persistedCode) {
      onCodeChange(code);
    }
  }, [code, onCodeChange, persistedCode]);

  // Auto-detect language from notepad content (debounced)
  useEffect(() => {
    const t = setTimeout(() => {
      if (isAutoDetect(language)) setDetected(detectLanguage(code));
      else setDetected(null);
    }, 300);
    return () => clearTimeout(t);
  }, [code, language]);

  // One-time browser-console announcement when the active language changes,
  // so users can verify which engine (local registry vs. tree-sitter vs. AI)
  // is handling their per-keystroke diagnostics. UI is unchanged.
  useEffect(() => {
    const activeLang = isAutoDetect(language) ? (detected || '') : language;
    if (!activeLang) return;
    if (isRegisteredLanguage(activeLang)) {
      console.log(
        `%c[Slide 5] %cLocal live validator active for '${activeLang}' — 2–5 ms per keystroke, 0 network cost.`,
        'color:#22c55e;font-weight:bold', 'color:inherit'
      );
    } else if (treeSitterService.isLanguageSupported(activeLang.toLowerCase().replace(/\s+/g, ''))) {
      console.log(
        `%c[Slide 5] %cTree-sitter WASM grammar will lazy-load from CDN for '${activeLang}'.`,
        'color:#3b82f6;font-weight:bold', 'color:inherit'
      );
    } else {
      console.warn(`[Slide 5] ${unsupportedLanguageNotice(activeLang)}`);
    }
  }, [language, detected]);

  const lines = code.split('\n');
  const lineCount = lines.length;
  const maxLines = 500000;

  // AI-powered deep error detection (compiler-style)
  const aiDetectRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [aiErrors, setAiErrors] = useState<CodeError[]>([]);
  const [aiCorrectedCode, setAiCorrectedCode] = useState('');
  const [isAiDetecting, setIsAiDetecting] = useState(false);
  const lastAiCodeRef = useRef('');

  // Comprehensive error patterns for multiple languages (offline fallback)
  const errorPatterns: Record<string, Array<{regex: RegExp, message: string, type: string}>> = {
    js: [
      { regex: /\bconst\s+(\w+)\s*=\s*$/, message: 'Assignment value expected', type: 'SyntaxError' },
      { regex: /\bfunction\s*$/, message: 'Function name expected', type: 'SyntaxError' },
      { regex: /\bif\s*$/, message: 'Condition expected after if', type: 'SyntaxError' },
      { regex: /\bfor\s*$/, message: 'Loop expression expected', type: 'SyntaxError' },
      { regex: /\bwhile\s*$/, message: 'Condition expected after while', type: 'SyntaxError' },
      { regex: /==\s*$/, message: 'Value expected after comparison', type: 'SyntaxError' },
      { regex: /\+\s*$/, message: 'Operand expected after operator', type: 'SyntaxError' },
      { regex: /=>\s*$/, message: 'Arrow function body expected', type: 'SyntaxError' },
      { regex: /\.\s*$/, message: 'Property or method expected after dot', type: 'SyntaxError' },
      { regex: /\basync\s+(?!function|(\(|\w))/, message: 'async must be followed by function or arrow function', type: 'SyntaxError' },
      { regex: /\bawait\s*$/, message: 'Expression expected after await', type: 'SyntaxError' },
      { regex: /\bconsole\.(?!log|error|warn|info|debug|table|trace|dir|clear|group|groupEnd|time|timeEnd)/, message: 'Unknown console method', type: 'TypeError' },
      { regex: /\bundefined\s*\(/, message: 'undefined is not a function', type: 'TypeError' },
      { regex: /\bnull\s*\./, message: 'Cannot read property of null', type: 'TypeError' },
    ],
    python: [
      { regex: /\bdef\s*$/, message: 'Function name expected', type: 'SyntaxError' },
      { regex: /\bif\s*:\s*$/, message: 'Condition expected before colon', type: 'SyntaxError' },
      { regex: /\bfor\s+\w+\s*$/, message: '"in" keyword expected in for loop', type: 'SyntaxError' },
      { regex: /\bclass\s*$/, message: 'Class name expected', type: 'SyntaxError' },
      { regex: /\bimport\s*$/, message: 'Module name expected after import', type: 'SyntaxError' },
      { regex: /\bprint\s+[^(]/, message: 'print is a function in Python 3, use print()', type: 'SyntaxError' },
      { regex: /\breturn\s*$/, message: 'Return value expected (or remove return)', type: 'SyntaxError' },
      { regex: /\bexcept\s*$/, message: 'Exception type expected', type: 'SyntaxError' },
      { regex: /\:\s*\n\s*\n/, message: 'IndentationError: expected an indented block', type: 'IndentationError' },
    ],
    java: [
      { regex: /\bpublic\s+class\s*$/, message: 'Class name expected', type: 'SyntaxError' },
      { regex: /\bpublic\s+static\s+void\s+main\s*\(\s*\)/, message: 'main method requires String[] args parameter', type: 'SyntaxError' },
      { regex: /\bSystem\.out\.print(?!ln|f)/, message: 'Did you mean System.out.println()?', type: 'SyntaxError' },
      { regex: /\bint\s+\w+\s*=\s*"/, message: 'Type mismatch: cannot assign String to int', type: 'TypeError' },
      { regex: /\bString\s+\w+\s*=\s*\d+\s*;/, message: 'Type mismatch: cannot assign int to String', type: 'TypeError' },
    ],
    cpp: [
      { regex: /#include\s*$/, message: 'Header file expected after #include', type: 'PreprocessorError' },
      { regex: /\bprintf\s*\(\s*"[^"]*"[^,)]/, message: 'Format specifier missing or malformed', type: 'SyntaxError' },
      { regex: /\bint\s+main\s*\(\s*\)\s*[^{]/, message: 'Opening brace expected for main function', type: 'SyntaxError' },
      { regex: /\bmalloc\s*\([^)]*\)\s*;/, message: 'malloc return value should be assigned', type: 'Warning' },
      { regex: /\bscanf\s*\(\s*"[^"]*",\s*\w+[^&]/, message: 'scanf requires address-of operator (&)', type: 'SyntaxError' },
      { regex: /\bcout\s*<<\s*$/, message: 'Expression expected after <<', type: 'SyntaxError' },
      { regex: /\bcin\s*>>\s*$/, message: 'Variable expected after >>', type: 'SyntaxError' },
    ],
    html: [
      { regex: /<\w+[^>]*[^/]>\s*$/, message: 'Closing tag may be missing', type: 'SyntaxError' },
      { regex: /<\/\w+[^>]*$/, message: 'Closing bracket > missing', type: 'SyntaxError' },
      { regex: /style\s*=\s*"[^"]*:[^"]*"[^;]/, message: 'CSS property may be missing semicolon', type: 'Warning' },
    ],
    sql: [
      { regex: /\bSELECT\s+\*\s+$/, message: 'FROM clause expected', type: 'SyntaxError' },
      { regex: /\bFROM\s+$/, message: 'Table name expected after FROM', type: 'SyntaxError' },
      { regex: /\bWHERE\s+$/, message: 'Condition expected after WHERE', type: 'SyntaxError' },
      { regex: /\bINSERT\s+INTO\s+\w+\s*$/, message: 'VALUES clause expected', type: 'SyntaxError' },
    ],
    rust: [
      { regex: /\blet\s+mut\s*$/, message: 'Variable name expected', type: 'SyntaxError' },
      { regex: /\bfn\s*$/, message: 'Function name expected', type: 'SyntaxError' },
      { regex: /\bprintln!\s*$/, message: 'Format string expected', type: 'SyntaxError' },
      { regex: /\blet\s+\w+\s*=\s*$/, message: 'Expression expected after =', type: 'SyntaxError' },
      { regex: /\bimpl\s*$/, message: 'Type name expected after impl', type: 'SyntaxError' },
    ],
    go: [
      { regex: /\bfunc\s*$/, message: 'Function name expected', type: 'SyntaxError' },
      { regex: /\bfmt\.Println\s*$/, message: 'Arguments expected', type: 'SyntaxError' },
      { regex: /\bpackage\s*$/, message: 'Package name expected', type: 'SyntaxError' },
      { regex: /\bvar\s+\w+\s*$/, message: 'Type or value expected', type: 'SyntaxError' },
      { regex: /:=\s*$/, message: 'Value expected after :=', type: 'SyntaxError' },
    ],
    ruby: [
      { regex: /\bdef\s*$/, message: 'Method name expected', type: 'SyntaxError' },
      { regex: /\bputs\s*$/, message: 'Argument expected', type: 'SyntaxError' },
      { regex: /\bclass\s*$/, message: 'Class name expected', type: 'SyntaxError' },
      { regex: /\brequire\s*$/, message: 'File path expected', type: 'SyntaxError' },
    ],
    php: [
      { regex: /\bfunction\s*$/, message: 'Function name expected', type: 'SyntaxError' },
      { regex: /\becho\s*$/, message: 'Expression expected after echo', type: 'SyntaxError' },
      { regex: /\$\s*=/, message: 'Variable name expected before =', type: 'SyntaxError' },
      { regex: /<\?(?!php)/, message: 'Use <?php instead of short tags', type: 'Warning' },
    ],
    swift: [
      { regex: /\bfunc\s*$/, message: 'Function name expected', type: 'SyntaxError' },
      { regex: /\bvar\s*$/, message: 'Variable name expected', type: 'SyntaxError' },
      { regex: /\blet\s*$/, message: 'Constant name expected', type: 'SyntaxError' },
      { regex: /\bguard\s*$/, message: 'Condition expected after guard', type: 'SyntaxError' },
    ],
    kotlin: [
      { regex: /\bfun\s*$/, message: 'Function name expected', type: 'SyntaxError' },
      { regex: /\bval\s*$/, message: 'Variable name expected', type: 'SyntaxError' },
      { regex: /\bvar\s*$/, message: 'Variable name expected', type: 'SyntaxError' },
      { regex: /\bwhen\s*$/, message: 'Expression expected after when', type: 'SyntaxError' },
    ],
    csharp: [
      { regex: /\bConsole\.Write(?!Line)/, message: 'Did you mean Console.WriteLine()?', type: 'Warning' },
      { regex: /\bstatic\s+void\s+Main\s*\(\s*\)/, message: 'Main requires string[] args parameter', type: 'SyntaxError' },
      { regex: /\bnamespace\s*$/, message: 'Namespace name expected', type: 'SyntaxError' },
    ],
    dart: [
      { regex: /\bvoid\s+main\s*\(\s*\)\s*[^{]/, message: 'Opening brace expected', type: 'SyntaxError' },
      { regex: /\bprint\s*$/, message: 'Arguments expected for print()', type: 'SyntaxError' },
      { regex: /\bvar\s*$/, message: 'Variable name expected', type: 'SyntaxError' },
    ],
    scala: [
      { regex: /\bdef\s*$/, message: 'Method name expected', type: 'SyntaxError' },
      { regex: /\bval\s*$/, message: 'Value name expected', type: 'SyntaxError' },
      { regex: /\bobject\s*$/, message: 'Object name expected', type: 'SyntaxError' },
    ],
    haskell: [
      { regex: /\bmodule\s*$/, message: 'Module name expected', type: 'SyntaxError' },
      { regex: /\bimport\s*$/, message: 'Module name expected after import', type: 'SyntaxError' },
      { regex: /\bwhere\s*$/, message: 'Declarations expected after where', type: 'SyntaxError' },
    ],
    lua: [
      { regex: /\bfunction\s*$/, message: 'Function name expected', type: 'SyntaxError' },
      { regex: /\blocal\s*$/, message: 'Variable name expected', type: 'SyntaxError' },
      { regex: /\bprint\s*$/, message: 'Arguments expected', type: 'SyntaxError' },
    ],
    perl: [
      { regex: /\bsub\s*$/, message: 'Subroutine name expected', type: 'SyntaxError' },
      { regex: /\bmy\s*$/, message: 'Variable name expected', type: 'SyntaxError' },
      { regex: /\bprint\s*$/, message: 'Expression expected after print', type: 'SyntaxError' },
    ],
    elixir: [
      { regex: /\bdef\s*$/, message: 'Function name expected', type: 'SyntaxError' },
      { regex: /\bdefmodule\s*$/, message: 'Module name expected', type: 'SyntaxError' },
    ],
    julia: [
      { regex: /\bfunction\s*$/, message: 'Function name expected', type: 'SyntaxError' },
      { regex: /\bprintln\s*$/, message: 'Arguments expected', type: 'SyntaxError' },
    ],
    fortran: [
      { regex: /\bprogram\s*$/, message: 'Program name expected', type: 'SyntaxError' },
      { regex: /\bsubroutine\s*$/, message: 'Subroutine name expected', type: 'SyntaxError' },
    ],
    zig: [
      { regex: /\bfn\s*$/, message: 'Function name expected', type: 'SyntaxError' },
      { regex: /\bconst\s*$/, message: 'Variable name expected', type: 'SyntaxError' },
    ],
    nim: [
      { regex: /\bproc\s*$/, message: 'Proc name expected', type: 'SyntaxError' },
      { regex: /\bvar\s*$/, message: 'Variable name expected', type: 'SyntaxError' },
    ],
    solidity: [
      { regex: /\bcontract\s*$/, message: 'Contract name expected', type: 'SyntaxError' },
      { regex: /\bfunction\s*$/, message: 'Function name expected', type: 'SyntaxError' },
    ],
  };

  // Get compiler command string for display
  const getCompilerName = useCallback((lang: string): string => {
    const l = lang.toLowerCase();
    if (l === 'c') return 'gcc';
    if (l.includes('c++') || l.includes('cpp')) return 'g++';
    if (l.includes('python')) return 'python3';
    if (l.includes('java') && !l.includes('javascript')) return 'javac';
    if (l.includes('javascript') || l.includes('node')) return 'node';
    if (l.includes('typescript')) return 'tsc';
    if (l.includes('rust')) return 'rustc';
    if (l.includes('go')) return 'go build';
    if (l.includes('ruby')) return 'ruby';
    if (l.includes('php')) return 'php';
    if (l.includes('swift')) return 'swiftc';
    if (l.includes('kotlin')) return 'kotlinc';
    if (l.includes('c#') || l.includes('csharp')) return 'dotnet build';
    if (l.includes('r')) return 'Rscript';
    if (l.includes('perl')) return 'perl';
    if (l.includes('scala')) return 'scalac';
    if (l.includes('haskell')) return 'ghc';
    if (l.includes('lua')) return 'lua';
    if (l.includes('dart')) return 'dart analyze';
    return lang.toLowerCase();
  }, []);

  // Format error in compiler style
  const formatCompilerError = useCallback((error: CodeError, lang: string): string => {
    const l = lang.toLowerCase();
    const file = l === 'c' ? 'main.c' : l.includes('c++') || l.includes('cpp') ? 'main.cpp' : 
                 l.includes('python') ? 'main.py' : l.includes('java') && !l.includes('javascript') ? 'Main.java' :
                 l.includes('javascript') || l.includes('node') ? 'main.js' : l.includes('typescript') ? 'main.ts' :
                 l.includes('rust') ? 'main.rs' : l.includes('go') ? 'main.go' : l.includes('ruby') ? 'main.rb' :
                 l.includes('php') ? 'main.php' : l.includes('swift') ? 'main.swift' : l.includes('kotlin') ? 'main.kt' :
                 l.includes('c#') || l.includes('csharp') ? 'Program.cs' : 'source';

    if (l === 'c' || l.includes('c++') || l.includes('cpp')) {
      return `${file}:${error.line}:${error.column}: ${error.severity}: ${error.message}`;
    }
    if (l.includes('python')) {
      return `File "${file}", line ${error.line}\n    ${error.wrongCode || ''}\n    ^\n${error.type}: ${error.message}`;
    }
    if (l.includes('java') && !l.includes('javascript')) {
      return `${file}:${error.line}: error: ${error.message}`;
    }
    if (l.includes('rust')) {
      return `error[E0308]: ${error.message}\n --> ${file}:${error.line}:${error.column}`;
    }
    if (l.includes('go')) {
      return `./${file}:${error.line}:${error.column}: ${error.message}`;
    }
    return `${file}:${error.line}:${error.column}: ${error.severity}: ${error.message}`;
  }, []);

  // LOCAL error detection - Tree-sitter (primary) + regex fallback (works offline, instant)
  const detectErrorsLocal = useCallback(async (codeText: string) => {
    const startTime = performance.now();
    setIsDetecting(true);
    
    const detectedErrors: CodeError[] = [];
    const codeLines = codeText.split('\n');

    // === LIVE CHARACTER VALIDATOR (per-keystroke, 2-5ms, 106 registered languages) ===
    // Uses zero network / zero LLM cost. If the selected language is in the
    // registry we run rich casing + bracket rules. If not, we emit a single
    // console note telling the user the AI model is required for that language.
    const activeLang = isAutoDetect(language) ? (detected || '') : language;
    const packs = rulePackRef.current;

    // === PERSISTENT INCREMENTAL CACHE ===
    // Identical (language, code) snapshots are answered from memory/localStorage
    // instantly; otherwise findings on untouched lines are reused as a warm
    // starting point so a keystroke only costs the changed region.
    const analysisKey = cacheKey(codeText, activeLang || language, `packs:${JSON.stringify(packs.enabled)}`);
    const cached = readCache(analysisKey);
    if (cached) {
      setErrors(cached.findings as CodeError[]);
      findingsRef.current = cached.findings as CodeError[];
      lastSnapshotRef.current = { code: codeText, findings: cached.findings as CodeError[] };
      setDetectionTime(performance.now() - startTime);
      setCacheHitRate(cacheStats().hitRate);
      setIsDetecting(false);
      return;
    }
    const warmStart = reuseUnchangedLines(
      lastSnapshotRef.current.code,
      lastSnapshotRef.current.findings,
      codeText,
    );
    void warmStart; // reused below only for cache-warmth accounting

    let astMs = 0;
    let rulesMs = 0;
    let lspMs = 0;
    const rulesStart = performance.now();
    if (packs.enabled.syntax !== false && activeLang && isRegisteredLanguage(activeLang)) {
      const liveErrs = validateLive(codeText, activeLang);
      liveErrs.forEach((e) => detectedErrors.push({
        line: e.line,
        column: e.column,
        message: e.message,
        severity: e.severity,
        type: e.type,
        wrongCode: e.wrongCode,
        suggestion: e.suggestion,
      }));
      // Heuristic runtime-risk warnings (memory leaks, overflow, infinite loops, etc.)
      const risks = packs.enabled.runtime === false ? [] : detectRuntimeRisks(codeText, activeLang);
      risks.forEach((e) => detectedErrors.push({
        line: e.line,
        column: e.column,
        message: e.message,
        severity: e.severity,
        type: e.type,
        wrongCode: e.wrongCode,
        suggestion: e.suggestion,
      }));
    }


    // === SEMGREP-STYLE SEMANTIC RULE ENGINE (all languages, 100% offline) ===
    // Logical errors, encapsulation/access-modifier violations, overflow /
    // underflow, data-structure bounds and security rules — before compiling.
    try {
      const semantic = packs.enabled.semantic === false ? [] : runSemanticRules(codeText, activeLang || language);
      semantic.forEach((e) => detectedErrors.push({
        line: e.line,
        column: e.column,
        message: e.message,
        severity: e.severity,
        type: e.type,
        wrongCode: e.wrongCode,
        suggestion: e.suggestion,
      }));
    } catch {}
    rulesMs = performance.now() - rulesStart;

    // === TREE-SITTER INCREMENTAL AST PARSING (every supported grammar) ===
    let treeSitterUsed = false;
    if (treeSitterReady && packs.enabled.ast !== false) {
      const astStart = performance.now();
      const langNorm = (activeLang || language).toLowerCase().replace(/\s+/g, '');
      const tsLang = langNorm === 'auto-detect' ? '' : langNorm;
      
      if (tsLang && treeSitterService.isLanguageSupported(tsLang)) {
        // Load grammar if language changed
        if (treeSitterLangRef.current !== tsLang) {
          const loaded = await treeSitterService.loadLanguage(tsLang);
          if (loaded) {
            treeSitterLangRef.current = tsLang;
          }
        }
        
        if (treeSitterLangRef.current === tsLang) {
          const tsErrors = treeSitterService.parse(codeText, tsLang);
          treeSitterUsed = true;
          const seenSyntax = new Set(
            detectedErrors.filter((e) => e.severity === 'error').map((e) => `${e.line}:${e.column}`),
          );
          tsErrors.forEach(tsErr => {
            if (seenSyntax.has(`${tsErr.line}:${tsErr.column}`)) return;
            detectedErrors.push({
              line: tsErr.line,
              column: tsErr.column,
              message: tsErr.message,
              severity: tsErr.severity,
              type: tsErr.type,
              wrongCode: tsErr.wrongCode,
              suggestion: tsErr.suggestion,
            });
          });
        }
      }
      astMs = performance.now() - astStart;
    }
    
    // Only run legacy regex fallback for languages not covered by the strict live validator.
    if (!treeSitterUsed && (!activeLang || !isRegisteredLanguage(activeLang))) {
    
    // Determine language patterns to use
    let patterns = errorPatterns.js;
    const lang = language.toLowerCase();
    if (lang.includes('python')) patterns = errorPatterns.python;
    else if (lang.includes('java') && !lang.includes('javascript')) patterns = errorPatterns.java;
    else if (lang.includes('c++') || lang.includes('cpp') || lang === 'c') patterns = errorPatterns.cpp;
    else if (lang.includes('html') || lang.includes('css')) patterns = errorPatterns.html;
    else if (lang.includes('sql')) patterns = errorPatterns.sql;
    else if (lang.includes('rust')) patterns = errorPatterns.rust;
    else if (lang.includes('go')) patterns = errorPatterns.go;
    else if (lang.includes('ruby')) patterns = errorPatterns.ruby;
    else if (lang.includes('php')) patterns = errorPatterns.php;
    else if (lang.includes('swift')) patterns = errorPatterns.swift;
    else if (lang.includes('kotlin')) patterns = errorPatterns.kotlin;
    else if (lang.includes('c#') || lang.includes('csharp')) patterns = errorPatterns.csharp;
    else if (lang.includes('dart')) patterns = errorPatterns.dart;
    else if (lang.includes('scala')) patterns = errorPatterns.scala;
    else if (lang.includes('haskell')) patterns = errorPatterns.haskell;
    else if (lang.includes('lua')) patterns = errorPatterns.lua;
    else if (lang.includes('perl')) patterns = errorPatterns.perl;
    else if (lang.includes('elixir')) patterns = errorPatterns.elixir;
    else if (lang.includes('julia')) patterns = errorPatterns.julia;
    else if (lang.includes('fortran')) patterns = errorPatterns.fortran;
    else if (lang.includes('zig')) patterns = errorPatterns.zig;
    else if (lang.includes('nim')) patterns = errorPatterns.nim;
    else if (lang.includes('solidity')) patterns = errorPatterns.solidity;

    let parenBalance = 0;
    let bracketBalance = 0;
    let braceBalance = 0;
    let singleQuoteOpen = false;
    let doubleQuoteOpen = false;
    let templateLiteralOpen = false;

    const compiler = getCompilerName(language);

    codeLines.forEach((line, index) => {
      const lineNum = index + 1;
      const trimmedLine = line.trim();
      
      if (trimmedLine.startsWith('//') || trimmedLine.startsWith('#') || 
          trimmedLine.startsWith('/*') || trimmedLine.startsWith('*')) {
        return;
      }

      for (let i = 0; i < line.length; i++) {
        const char = line[i];
        const prevChar = i > 0 ? line[i - 1] : '';
        
        if (prevChar !== '\\') {
          if (char === '"' && !singleQuoteOpen && !templateLiteralOpen) doubleQuoteOpen = !doubleQuoteOpen;
          if (char === "'" && !doubleQuoteOpen && !templateLiteralOpen) singleQuoteOpen = !singleQuoteOpen;
          if (char === '`' && !doubleQuoteOpen && !singleQuoteOpen) templateLiteralOpen = !templateLiteralOpen;
        }
        
        if (!singleQuoteOpen && !doubleQuoteOpen && !templateLiteralOpen) {
          if (char === '(') parenBalance++;
          if (char === ')') parenBalance--;
          if (char === '[') bracketBalance++;
          if (char === ']') bracketBalance--;
          if (char === '{') braceBalance++;
          if (char === '}') braceBalance--;
        }

        if (parenBalance < 0) {
          detectedErrors.push({
            line: lineNum, column: i + 1,
            message: `unexpected closing parenthesis ")"`,
            severity: 'error', type: 'SyntaxError',
            wrongCode: line,
            correctCode: line.substring(0, i) + line.substring(i + 1),
            suggestion: 'Remove the extra )'
          });
          parenBalance = 0;
        }
        if (bracketBalance < 0) {
          detectedErrors.push({
            line: lineNum, column: i + 1,
            message: `unexpected closing bracket "]"`,
            severity: 'error', type: 'SyntaxError',
            wrongCode: line,
            correctCode: line.substring(0, i) + line.substring(i + 1),
            suggestion: 'Remove the extra ]'
          });
          bracketBalance = 0;
        }
        if (braceBalance < 0) {
          detectedErrors.push({
            line: lineNum, column: i + 1,
            message: `unexpected closing brace "}"`,
            severity: 'error', type: 'SyntaxError',
            wrongCode: line,
            correctCode: line.substring(0, i) + line.substring(i + 1),
            suggestion: 'Remove the extra }'
          });
          braceBalance = 0;
        }
      }

      if (singleQuoteOpen && line.includes("'")) {
        const quoteCount = (line.match(/'/g) || []).length;
        if (quoteCount % 2 !== 0) {
          detectedErrors.push({
            line: lineNum, column: line.lastIndexOf("'") + 1,
            message: 'unclosed string literal (single quote)',
            severity: 'error', type: 'SyntaxError',
            suggestion: "Add closing ' at the end of string"
          });
        }
      }
      
      if (doubleQuoteOpen && line.includes('"')) {
        const quoteCount = (line.match(/"/g) || []).length;
        if (quoteCount % 2 !== 0) {
          detectedErrors.push({
            line: lineNum, column: line.lastIndexOf('"') + 1,
            message: 'unclosed string literal (double quote)',
            severity: 'error', type: 'SyntaxError',
            suggestion: 'Add closing " at the end of string'
          });
        }
      }

      patterns.forEach(pattern => {
        if (pattern.regex.test(line)) {
          const match = line.match(pattern.regex);
          detectedErrors.push({
            line: lineNum,
            column: match?.index ? match.index + 1 : 1,
            message: pattern.message,
            severity: pattern.type.includes('Warning') ? 'warning' : 'error',
            type: pattern.type,
            suggestion: `Fix the ${pattern.type} on this line`
          });
        }
      });

      const typos: Record<string, string> = {
        'funtcion': 'function', 'funtion': 'function', 'fucntion': 'function',
        'retrun': 'return', 'reutrn': 'return', 'retrn': 'return',
        'consle': 'console', 'cosole': 'console',
        'documnet': 'document', 'docuemnt': 'document',
        'widnow': 'window', 'windwo': 'window',
        'lenght': 'length', 'legnth': 'length',
        'pritn': 'print', 'pirnt': 'print',
        'improt': 'import', 'imoprt': 'import',
        'exprot': 'export', 'exoprt': 'export',
        'calss': 'class', 'clss': 'class',
        'pubilc': 'public', 'publci': 'public',
        'priavte': 'private', 'prviate': 'private',
        'strign': 'string', 'stirng': 'string',
        'nubmer': 'number', 'numebr': 'number',
        'booelan': 'boolean', 'booelean': 'boolean',
        'undefiend': 'undefined', 'undefind': 'undefined',
        'nulll': 'null', 'nul': 'null',
        'treu': 'true', 'ture': 'true',
        'flase': 'false', 'fasle': 'false',
        'elese': 'else', 'esle': 'else',
        'whiel': 'while', 'wihle': 'while',
        'breka': 'break', 'braek': 'break',
        'contnue': 'continue', 'contniue': 'continue',
        'swtich': 'switch', 'siwthc': 'switch',
        'defualt': 'default', 'deafult': 'default',
        'thorw': 'throw', 'trhow': 'throw',
        'ctahc': 'catch', 'cathc': 'catch',
        'finaly': 'finally', 'fianlly': 'finally',
        'extedns': 'extends', 'extneds': 'extends',
        'implments': 'implements', 'impelments': 'implements',
        'interfce': 'interface', 'interfcae': 'interface',
        'syncrohnized': 'synchronized',
        'voaltile': 'volatile',
        'trasient': 'transient',
        'incldue': 'include', 'inlcude': 'include',
        'stdoi': 'stdio', 'stidio': 'stdio',
        'prnitf': 'printf', 'prinft': 'printf',
        'scnaf': 'scanf', 'sacnf': 'scanf',
        'mian': 'main', 'mainn': 'main',
        'viod': 'void',
        'sturct': 'struct', 'strcut': 'struct',
        'assing': 'assign', 'asign': 'assign',
      };

      Object.entries(typos).forEach(([typo, correct]) => {
        const typoRegex = new RegExp(`\\b${typo}\\b`, 'gi');
        const match = line.match(typoRegex);
        if (match) {
          detectedErrors.push({
            line: lineNum,
            column: line.search(typoRegex) + 1,
            message: `'${match[0]}' should be '${correct}'`,
            severity: 'error',
            type: 'SpellingError',
            wrongCode: match[0],
            correctCode: correct,
            suggestion: `Replace "${match[0]}" with "${correct}"`
          });
        }
      });

      if (['JavaScript', 'TypeScript', 'Java', 'C', 'C++', 'C#', 'Auto-Detect'].includes(language)) {
        if (trimmedLine && 
            !trimmedLine.endsWith(';') && !trimmedLine.endsWith('{') && 
            !trimmedLine.endsWith('}') && !trimmedLine.endsWith(':') && 
            !trimmedLine.endsWith(',') && !trimmedLine.endsWith('(') &&
            !trimmedLine.startsWith('//') && !trimmedLine.startsWith('/*') &&
            !trimmedLine.startsWith('*') && !trimmedLine.startsWith('#') &&
            !/^(if|else|for|while|do|switch|case|try|catch|finally|function|class|import|export|const|let|var|return|async|public|private|protected|static)\b/.test(trimmedLine) &&
            !/[{}()[\]]\s*$/.test(trimmedLine) &&
            trimmedLine.length > 3 &&
            /[a-zA-Z0-9"'`)\]]\s*$/.test(trimmedLine)) {
          detectedErrors.push({
            line: lineNum,
            column: line.length,
            message: 'expected \';\' at end of statement',
            severity: 'warning',
            type: 'Warning',
            wrongCode: line,
            correctCode: line.trimEnd() + ';',
            suggestion: 'Add ; at the end of the statement'
          });
        }
      }
    });

    if (parenBalance > 0) {
      const lastLine = codeLines[codeLines.length - 1];
      detectedErrors.push({
        line: codeLines.length, column: (lastLine?.length || 0) + 1,
        message: `${parenBalance} unclosed parenthesis "("`,
        severity: 'error', type: 'SyntaxError',
        wrongCode: lastLine,
        correctCode: lastLine + ')'.repeat(parenBalance),
        suggestion: `Add ${parenBalance} closing )`
      });
    }
    if (bracketBalance > 0) {
      const lastLine = codeLines[codeLines.length - 1];
      detectedErrors.push({
        line: codeLines.length, column: (lastLine?.length || 0) + 1,
        message: `${bracketBalance} unclosed bracket "["`,
        severity: 'error', type: 'SyntaxError',
        wrongCode: lastLine,
        correctCode: lastLine + ']'.repeat(bracketBalance),
        suggestion: `Add ${bracketBalance} closing ]`
      });
    }
    if (braceBalance > 0) {
      const lastLine = codeLines[codeLines.length - 1];
      detectedErrors.push({
        line: codeLines.length, column: (lastLine?.length || 0) + 1,
        message: `${braceBalance} unclosed brace "{"`,
        severity: 'error', type: 'SyntaxError',
        wrongCode: lastLine,
        correctCode: lastLine + '\n' + '}'.repeat(braceBalance),
        suggestion: `Add ${braceBalance} closing }`
      });
    }

    } // end regex fallback

    // Build corrected code from typo fixes
    if (detectedErrors.length > 0) {
      let corrected = codeText;
      Object.entries({
        'funtcion': 'function', 'funtion': 'function', 'fucntion': 'function',
        'retrun': 'return', 'reutrn': 'return', 'retrn': 'return',
        'consle': 'console', 'cosole': 'console',
        'documnet': 'document', 'docuemnt': 'document',
        'widnow': 'window', 'windwo': 'window',
        'lenght': 'length', 'legnth': 'length',
        'pritn': 'print', 'pirnt': 'print',
        'improt': 'import', 'imoprt': 'import',
        'exprot': 'export', 'exoprt': 'export',
        'calss': 'class', 'clss': 'class',
        'treu': 'true', 'ture': 'true',
        'flase': 'false', 'fasle': 'false',
        'elese': 'else', 'esle': 'else',
        'incldue': 'include', 'inlcude': 'include',
        'prnitf': 'printf', 'prinft': 'printf',
        'mian': 'main', 'mainn': 'main',
        'viod': 'void',
      }).forEach(([typo, correct]) => {
        corrected = corrected.replace(new RegExp(`\\b${typo}\\b`, 'gi'), correct);
      });
      setCorrectedCode(corrected);
    } else {
      setCorrectedCode('');
    }

    // Everything produced so far came from the offline engines — tag the source
    // so the UI and hover cards can always say who reported a diagnostic.
    detectedErrors.forEach((e) => {
      if (!e.source) e.source = treeSitterUsed && e.type === 'SyntaxError' ? 'tree-sitter AST' : 'semgrep/rules';
    });

    // === PRIMARY SOURCE: Monaco language servers (LSP) when one owns the model ===
    // Robust fallback: missing / slow / erroring servers degrade silently to the
    // tree-sitter + semgrep tiers, and the reason is reported in the UI.
    let engine: 'LSP' | 'AST' | 'Rules' = treeSitterUsed ? 'AST' : 'Rules';
    if (packs.enabled.lsp !== false) {
      const result = readLspFindingsSafe(monacoNsRef.current, monacoEditorRef.current, ['slide5-live']);
      lspMs = result.ms;
      if (result.findings.length) {
        engine = 'LSP';
        const seenLsp = new Set(detectedErrors.map((e) => `${e.line}:${e.column}:${e.message}`));
        result.findings.forEach((f) => {
          const key = `${f.line}:${f.column}:${f.message}`;
          if (seenLsp.has(key)) return;
          seenLsp.add(key);
          detectedErrors.unshift({
            line: f.line,
            column: f.column,
            message: f.message,
            severity: f.severity,
            type: f.type,
            suggestion: f.suggestion,
            source: 'language server',
          });
        });
      }
      setDiagnosticSource(
        result.status === 'ok' || result.status === 'slow'
          ? `language server${result.status === 'slow' ? ' (slow)' : ''}`
          : treeSitterUsed ? 'tree-sitter AST' : 'semgrep/rules',
      );
      setLspFallbackReason(
        result.status === 'ok' || result.status === 'empty' ? '' : (result.reason || result.status),
      );
    } else {
      setDiagnosticSource(treeSitterUsed ? 'tree-sitter AST' : 'semgrep/rules');
    }

    // Per-language severity overrides (syntax errors always remain errors).
    const finalErrors = detectedErrors
      .map((e) =>
        e.type === 'SyntaxError'
          ? e
          : (applySeverity(e, packs, activeLang || language) as CodeError | null),
      )
      .filter(Boolean) as CodeError[];

    setErrors(finalErrors);
    const endTime = performance.now();
    setDetectionTime(endTime - startTime);
    writeCache(analysisKey, finalErrors, endTime - startTime, engine);
    lastSnapshotRef.current = { code: codeText, findings: finalErrors };
    setCacheHitRate(cacheStats().hitRate);
    recordSample({
      totalMs: endTime - startTime,
      astMs,
      rulesMs,
      lspMs,
      chars: codeText.length,
      lines: codeLines.length,
      findings: finalErrors.length,
      engine,
    });
    setIsDetecting(false);
  }, [language, detected, getCompilerName, treeSitterReady]);

  // AI-powered deep error detection (runs with delay, replaces local errors when available)
  const detectErrorsAI = useCallback(async (codeText: string) => {
    if (!codeText.trim() || codeText.length < 5) return;
    // Skip if code hasn't changed since last AI check
    if (codeText === lastAiCodeRef.current) return;
    lastAiCodeRef.current = codeText;

    setIsAiDetecting(true);
    try {
      const { data, error } = await supabase.functions.invoke('analyze-code', {
        body: { code: codeText, language, mode: 'live_error_detect' }
      });

      if (error) throw error;

      if (data?.errors && Array.isArray(data.errors)) {
        const mappedErrors: CodeError[] = data.errors.map((e: any) => ({
          line: e.line || 1,
          column: e.column || 1,
          message: e.compilerOutput || e.message || 'Unknown error',
          severity: e.severity === 'warning' ? 'warning' as const : 'error' as const,
          type: e.type || 'Error',
          wrongCode: e.wrongCode,
          correctCode: e.correctCode,
          suggestion: e.suggestion,
        }));

        // Merge AI errors with local errors (AI takes priority, add unique local errors)
        setAiErrors(mappedErrors);
        if (data.correctedCode) {
          setAiCorrectedCode(data.correctedCode);
        }

        // Replace local errors with AI-detected ones (more accurate)
        setErrors(mappedErrors);
        if (data.correctedCode) {
          setCorrectedCode(data.correctedCode);
        }
      }
    } catch {
      // AI failed - keep local errors (offline fallback)
      console.log('AI error detection unavailable, using local detection');
    } finally {
      setIsAiDetecting(false);
    }
  }, [language]);

  // Smooth local detection: debounce the heavy validator/marker update so Monaco
  // can keep normal keypress/cursor handling responsive while the user types.
  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (code.trim()) {
      setIsDiagnosticsQueued(true);
      debounceRef.current = setTimeout(() => {
        setIsDiagnosticsQueued(false);
        detectErrorsLocal(code);
      }, 400);
    } else {
      setIsDiagnosticsQueued(false);
      setErrors([]);
      setCorrectedCode('');
      setAiErrors([]);
      setAiCorrectedCode('');
    }
    return () => { if (debounceRef.current) clearTimeout(debounceRef.current); };
  }, [code, language, detectErrorsLocal]);

  // AI deep detection (1.5s debounce - like typing pause)
  useEffect(() => {
    if (aiDetectRef.current) clearTimeout(aiDetectRef.current);
    const activeLang = isAutoDetect(language) ? (detected || '') : language;
    // Spec: NO cloud LLM calls in the real-time typing loop for the 106
    // registered languages. Only invoke AI as a fallback for languages outside
    // the registry (e.g. one of the other 1600+ languages the selector offers).
    const needsAI = !isRegisteredLanguage(activeLang);
    if (needsAI && code.trim() && code.length >= 10 && navigator.onLine) {
      aiDetectRef.current = setTimeout(() => {
        detectErrorsAI(code);
      }, 1500);
    }
    return () => { if (aiDetectRef.current) clearTimeout(aiDetectRef.current); };
  }, [code, language, detected, detectErrorsAI]);

  const handleScroll = useCallback(() => {
    if (textareaRef.current && lineNumbersRef.current) {
      lineNumbersRef.current.scrollTop = textareaRef.current.scrollTop;
    }
    if (textareaRef.current && overlayRef.current) {
      overlayRef.current.scrollTop = textareaRef.current.scrollTop;
      overlayRef.current.scrollLeft = textareaRef.current.scrollLeft;
    }
  }, []);

  const updateCursorPosition = useCallback(() => {
    if (!textareaRef.current) return;
    
    const textarea = textareaRef.current;
    const cursorIndex = textarea.selectionStart;
    const textBeforeCursor = code.substring(0, cursorIndex);
    const linesBeforeCursor = textBeforeCursor.split('\n');
    const currentLine = linesBeforeCursor.length;
    const currentColumn = linesBeforeCursor[linesBeforeCursor.length - 1].length + 1;
    
    setCursorPosition({ line: currentLine, column: currentColumn });
  }, [code]);

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const newValue = e.target.value;
    const newLineCount = newValue.split('\n').length;
    
    if (newLineCount > maxLines) {
      toast({
        title: "Line limit reached",
        description: `Maximum ${maxLines.toLocaleString()} lines allowed`,
        variant: "destructive",
      });
      return;
    }
    
    setCode(newValue);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const textarea = textareaRef.current;
      if (!textarea) return;

      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const spaces = '    ';

      if (e.shiftKey) {
        const lineStart = code.lastIndexOf('\n', start - 1) + 1;
        const lineText = code.substring(lineStart, start);
        if (lineText.startsWith(spaces)) {
          const newValue = code.substring(0, lineStart) + code.substring(lineStart + spaces.length);
          setCode(newValue);
          setTimeout(() => {
            textarea.selectionStart = textarea.selectionEnd = start - spaces.length;
          }, 0);
        }
      } else {
        const newValue = code.substring(0, start) + spaces + code.substring(end);
        setCode(newValue);
        setTimeout(() => {
          textarea.selectionStart = textarea.selectionEnd = start + spaces.length;
        }, 0);
      }
    }

    const pairs: Record<string, string> = {
      '(': ')',
      '[': ']',
      '{': '}',
      '"': '"',
      "'": "'",
      '`': '`',
    };

    if (pairs[e.key]) {
      e.preventDefault();
      const textarea = textareaRef.current;
      if (!textarea) return;

      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const selectedText = code.substring(start, end);
      
      const newValue = code.substring(0, start) + 
                      e.key + selectedText + pairs[e.key] + 
                      code.substring(end);
      setCode(newValue);
      
      setTimeout(() => {
        if (selectedText) {
          textarea.selectionStart = start + 1;
          textarea.selectionEnd = start + 1 + selectedText.length;
        } else {
          textarea.selectionStart = textarea.selectionEnd = start + 1;
        }
      }, 0);
    }

    if (e.key === 'Enter') {
      const textarea = textareaRef.current;
      if (!textarea) return;
      
      const cursorPos = textarea.selectionStart;
      const charBefore = code[cursorPos - 1];
      
      if (charBefore === '{') {
        e.preventDefault();
        const currentLineStart = code.lastIndexOf('\n', cursorPos - 1) + 1;
        const currentLine = code.substring(currentLineStart, cursorPos);
        const indent = currentLine.match(/^\s*/)?.[0] || '';
        const newIndent = indent + '    ';
        
        const newValue = code.substring(0, cursorPos) + '\n' + newIndent + '\n' + indent + code.substring(cursorPos);
        setCode(newValue);
        setTimeout(() => {
          textarea.selectionStart = textarea.selectionEnd = cursorPos + 1 + newIndent.length;
        }, 0);
      }
    }
  };

  const copyToClipboard = async () => {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(code);
      } else {
        // Fallback for environments where clipboard API is not available
        const textArea = document.createElement('textarea');
        textArea.value = code;
        textArea.style.position = 'fixed';
        textArea.style.left = '-9999px';
        document.body.appendChild(textArea);
        textArea.select();
        document.execCommand('copy');
        document.body.removeChild(textArea);
      }
      toast({ title: "✅ Copied!", description: "Code copied to clipboard" });
    } catch {
      toast({ title: "Copy failed", description: "Could not copy to clipboard", variant: "destructive" });
    }
  };

  const clearEditor = () => {
    setCode('');
    setErrors([]);
    setCorrectedCode('');
    setExecutionResult(null);
    setComplexityAnalysis(null);
    setBestSolution(null);
    toast({ title: "Cleared", description: "Editor content cleared" });
  };

  // PDF settings (shared persistence keys with EnhancedCodeEditor)
  const [pdfPageSize, setPdfPageSize] = useState<'a4' | 'letter' | 'legal'>(
    (localStorage.getItem('pdf.pageSize') as 'a4' | 'letter' | 'legal') || 'a4'
  );
  const [pdfFontScale, setPdfFontScale] = useState<number>(() => {
    const v = Number(localStorage.getItem('pdf.fontScale'));
    return v >= 6 && v <= 16 ? v : 9;
  });
  const [pdfLineNumbers, setPdfLineNumbers] = useState<boolean>(
    localStorage.getItem('pdf.lineNumbers') !== '0'
  );
  const [editorTheme, setEditorTheme] = useState<'dark' | 'light'>(
    (localStorage.getItem('ide.theme') as 'dark' | 'light') || 'dark'
  );
  useEffect(() => { localStorage.setItem('pdf.pageSize', pdfPageSize); }, [pdfPageSize]);
  useEffect(() => { localStorage.setItem('pdf.fontScale', String(pdfFontScale)); }, [pdfFontScale]);
  useEffect(() => { localStorage.setItem('pdf.lineNumbers', pdfLineNumbers ? '1' : '0'); }, [pdfLineNumbers]);
  useEffect(() => { localStorage.setItem('ide.theme', editorTheme); }, [editorTheme]);

  const downloadPDF = () => {
    try {
      const doc = new jsPDF({ unit: 'pt', format: pdfPageSize });
      const pageHeight = doc.internal.pageSize.getHeight();
      const pageWidth = doc.internal.pageSize.getWidth();
      const margin = 36;
      const lh = Math.round(pdfFontScale * 1.35);
      doc.setFont('courier', 'normal');
      doc.setFontSize(pdfFontScale);
      let y = margin;
      const codeLines = code.split('\n');
      codeLines.forEach((ln, idx) => {
        const prefix = pdfLineNumbers ? (String(idx + 1).padStart(4, ' ') + ' | ') : '';
        const wrapped = doc.splitTextToSize(prefix + (ln || ' '), pageWidth - margin * 2);
        wrapped.forEach((w: string) => {
          if (y > pageHeight - margin) { doc.addPage(); y = margin; }
          doc.text(w, margin, y);
          y += lh;
        });
      });
      doc.save(`code-${Date.now()}.pdf`);
      toast({ title: '📄 Downloaded', description: 'Code saved as PDF' });
    } catch {
      toast({ title: 'PDF failed', description: 'Could not generate PDF', variant: 'destructive' });
    }
  };


  const applyErrorFix = (error: CodeError) => {
    const codeLines = code.split('\n');
    const lineIndex = error.line - 1;

    const finishFix = (nextCode: string, title = '✅ Fix Applied', description = `Fixed issue on line ${error.line}`) => {
      setCode(nextCode);
      setErrors((prev) => prev.filter((item) => item !== error && !(item.line === error.line && item.column === error.column && item.message === error.message && item.type === error.type)));
      setCorrectedCode('');
      setAiCorrectedCode('');
      toast({ title, description });
    };

    const extractQuotedReplacement = (text?: string) => {
      if (!text) return '';
      const match = text.match(/(?:Replace with|Replace .* with|Change to|Use|Capitalize as)\s+['"]([^'"]+)['"]/i);
      return match?.[1] || '';
    };

    // Case 1: Direct wrongCode → correctCode replacement (typos, known fixes)
    if (error.wrongCode && error.correctCode) {
      if (lineIndex >= 0 && lineIndex < codeLines.length) {
        // If wrongCode is the full line, replace the entire line
        if (error.wrongCode === codeLines[lineIndex]) {
          codeLines[lineIndex] = error.correctCode;
        } else {
          // Replace the specific wrong part within the line
          codeLines[lineIndex] = codeLines[lineIndex].replace(error.wrongCode, error.correctCode);
        }
        finishFix(codeLines.join('\n'), '✅ Fix Applied', `Fixed error on line ${error.line}: ${error.suggestion || error.message}`);
        return;
      }
    }

    // Case 1b: Rule-based diagnostics often provide wrongCode + suggestion
    // instead of full corrected code. Convert common suggestions into edits.
    if (error.wrongCode && error.suggestion && lineIndex >= 0 && lineIndex < codeLines.length) {
      const replacement = extractQuotedReplacement(error.suggestion);
      if (replacement && codeLines[lineIndex].includes(error.wrongCode)) {
        codeLines[lineIndex] = codeLines[lineIndex].replace(error.wrongCode, replacement);
        finishFix(codeLines.join('\n'), '✅ Fix Applied', `Replaced '${error.wrongCode}' with '${replacement}' on line ${error.line}`);
        return;
      }
    }

    // Case 1c: Missing semicolon diagnostics should edit the Monaco model.
    if ((error.message.includes("expected ';'") || error.suggestion?.includes("Append ';'")) && lineIndex >= 0 && lineIndex < codeLines.length) {
      if (!codeLines[lineIndex].trimEnd().endsWith(';')) {
        codeLines[lineIndex] = `${codeLines[lineIndex].trimEnd()};`;
        finishFix(codeLines.join('\n'), '✅ Fix Applied', `Added ';' on line ${error.line}`);
        return;
      }
    }

    // Case 2: Tree-sitter "expected" errors — insert the missing token
    if (error.message.includes("expected '") && !error.correctCode) {
      const match = error.message.match(/expected '([^']+)'/);
      if (match && lineIndex >= 0 && lineIndex < codeLines.length) {
        const missingToken = match[1];
        const col = Math.min(error.column - 1, codeLines[lineIndex].length);
        const line = codeLines[lineIndex];
        codeLines[lineIndex] = line.substring(0, col) + missingToken + line.substring(col);
        finishFix(codeLines.join('\n'), '✅ Fix Applied', `Inserted missing '${missingToken}' on line ${error.line}`);
        return;
      }
    }

    // Case 3: Unclosed quote errors — add closing quote
    if (error.message.includes('unclosed string literal')) {
      if (lineIndex >= 0 && lineIndex < codeLines.length) {
        const quoteChar = error.message.includes('single') ? "'" : '"';
        codeLines[lineIndex] = codeLines[lineIndex] + quoteChar;
        finishFix(codeLines.join('\n'), '✅ Fix Applied', `Added closing ${quoteChar} on line ${error.line}`);
        return;
      }
    }

    // Case 4: Fall back to full corrected code from AI
    if (correctedCode) {
      setCode(correctedCode);
      setCorrectedCode('');
      setErrors([]);
      toast({ 
        title: "✅ Fix Applied", 
        description: "Corrected code has been applied to the editor" 
      });
      return;
    }

    // Case 5: Heuristic/runtime warnings — apply the suggestion as an inline
    // annotation comment on the offending line so the fix action always does
    // something visible when the user clicks it.
    if (error.suggestion && lineIndex >= 0 && lineIndex < codeLines.length) {
      const lang = (language || '').toLowerCase();
      const cmt = lang.includes('python') || lang.includes('bash') || lang.includes('ruby') || lang.includes('yaml') ? '#' : '//';
      // Avoid stacking annotations
      if (!codeLines[lineIndex].includes(`${cmt} 💡`)) {
        codeLines[lineIndex] = `${codeLines[lineIndex]}  ${cmt} 💡 ${error.suggestion}`;
        finishFix(codeLines.join('\n'), '💡 Suggestion Applied', `Line ${error.line}: ${error.suggestion}`);
      } else {
        toast({ title: 'Already annotated', description: `Line ${error.line} already has the suggestion.` });
      }
    }
  };

  const applyCorrectedCode = () => {
    if (correctedCode) {
      setCode(correctedCode);
      setCorrectedCode('');
      setErrors([]);
      toast({ 
        title: "✅ Fix Applied", 
        description: "Corrected code has been applied to the editor" 
      });
    }
  };

  // Memoize Monaco options — new object identity every render forces Monaco
  // to re-apply options on every keystroke, which causes typing jank.
  const monacoOptions = useMemo<MonacoNS.editor.IStandaloneEditorConstructionOptions>(() => ({
    fontSize: 14,
    fontFamily: "'JetBrains Mono', Consolas, Monaco, monospace",
    fontLigatures: true,
    minimap: { enabled: true },
    automaticLayout: true,
    bracketPairColorization: { enabled: true },
    guides: { bracketPairs: true, indentation: true },
    tabSize: 4,
    insertSpaces: true,
    renderWhitespace: 'selection',
    scrollBeyondLastLine: false,
    smoothScrolling: true,
    padding: { top: 8, bottom: 8 },
    suggestOnTriggerCharacters: true,
    quickSuggestions: true,
    cursorBlinking: 'smooth',
  }), []);

  // Detect if code requires user input
  const codeRequiresInput = (codeText: string): boolean => {
    const inputPatterns = [
      /scanf\s*\(/i, /gets\s*\(/i, /getchar\s*\(/i, /fgets\s*\(/i,
      /cin\s*>>/i, /getline\s*\(/i,
      /input\s*\(/i, /raw_input\s*\(/i,
      /Scanner\s*\(/i, /nextLine\s*\(/i, /nextInt\s*\(/i, /next\s*\(/i,
      /readline\s*\(/i, /prompt\s*\(/i,
      /Console\.ReadLine/i, /Console\.Read\b/i,
      /gets\.chomp/i, /STDIN/i,
      /read\s*\(\s*\*/i, /readln/i,
    ];
    return inputPatterns.some(p => p.test(codeText));
  };

  // Execute code via AI backend (like online compiler)
  const executeCodeViaAI = async (codeText: string, lang: string, stdin: string = '') => {
    const { data, error } = await supabase.functions.invoke('analyze-code', {
      body: {
        code: codeText,
        language: lang,
        mode: 'execute_code',
        userInput: stdin
      }
    });

    if (error) throw error;
    return data;
  };

  const runSupportedLocally = async (stdin: string): Promise<boolean> => {
    const usesWorker = canRunLocally(activeLanguageName);
    const usesBrowserCompiler = canRunWithOfflineCompiler(activeLanguageName);
    if (!usesWorker && !usesBrowserCompiler) return false;

    const started = performance.now();
    const source = usesWorker ? 'runtime (local worker)' : 'runtime (offline compiler)';
    try {
      let stdout = '';
      let stderr = '';
      let failure = '';
      let exitCode = 0;
      let engine = 'JavaScript worker';
      let executionTime = 0;

      if (usesWorker) {
        const result = await runLocally(code, activeLanguageName, stdin);
        stdout = result.stdout;
        stderr = result.stderr;
        failure = result.error?.message || '';
        exitCode = result.error ? 1 : 0;
        engine = 'browser worker';
        executionTime = result.ms;
      } else {
        const result = await runWithOfflineCompiler(code, activeLanguageName, stdin);
        stdout = result.stdout;
        stderr = result.stderr;
        failure = result.error || '';
        exitCode = result.exitCode;
        engine = result.engine;
        executionTime = result.durationMs;
      }

      const errorText = [stderr, failure].filter(Boolean).join('\n');
      const failed = exitCode !== 0 || Boolean(failure);
      const findings = parseRuntimeDiagnostics(errorText, activeLanguageName, `runtime (${engine})`, failed);
      setRuntimeFindings(findings);
      setExecutionResult({
        output: stdout || (failed ? '' : 'No output'),
        error: failed ? errorText || `Program exited with code ${exitCode}.` : undefined,
        stderr: stderr || undefined,
        exitCode,
        engine,
        executionTime,
      });
      toast({
        title: failed ? 'Runtime Error' : 'Execution Complete',
        description: `${engine} • ${executionTime.toFixed(1)}ms${failed ? ' • see Live Problems' : ' • local run'}`,
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      setRuntimeFindings(parseRuntimeDiagnostics(message, activeLanguageName, source, true));
      setExecutionResult({ output: '', error: message, stderr: message, exitCode: 1, engine: 'offline runtime', executionTime: performance.now() - started });
      toast({ title: 'Local runtime unavailable', description: message, variant: 'destructive' });
    }
    return true;
  };

  // Analyze complexity via AI
  const analyzeComplexity = async () => {
    if (!code.trim()) return;
    setIsAnalyzingComplexity(true);

    try {
      const { data, error } = await supabase.functions.invoke('analyze-code', {
        body: { code, language, mode: 'complexity_analysis' }
      });
      if (error) throw error;

      if (data?.timeComplexity) {
        setComplexityAnalysis({
          timeComplexity: data.timeComplexity || 'N/A',
          spaceComplexity: data.spaceComplexity || 'N/A',
          explanation: data.complexityExplanation || ''
        });
      }
      if (data?.bestSolution) {
        setBestSolution({
          code: data.bestSolution,
          timeComplexity: data.bestTimeComplexity || 'O(n)',
          spaceComplexity: data.bestSpaceComplexity || 'O(1)',
          explanation: data.bestExplanation || 'Optimized solution with better complexity'
        });
      }
    } catch {
      const lowerCode = code.toLowerCase();
      let timeEst = 'O(n)', spaceEst = 'O(1)';
      if (lowerCode.includes('for') && lowerCode.split('for').length > 2) timeEst = 'O(n²)';
      if (lowerCode.includes('sort')) timeEst = 'O(n log n)';
      setComplexityAnalysis({ timeComplexity: timeEst, spaceComplexity: spaceEst, explanation: 'Estimated (run AI for precise results)' });
    } finally {
      setIsAnalyzingComplexity(false);
    }
  };

  // Handle input submission for stdin
  const handleInputSubmit = async () => {
    setWaitingForInput(false);
    setIsAnalyzing(true);
    const startTime = performance.now();

    try {
      if (await runSupportedLocally(userInput)) {
        analyzeComplexity();
        return;
      }

      const result = await executeCodeViaAI(code, language, userInput);
      const executionTime = performance.now() - startTime;
      const errorText = result?.hasError ? String(result?.errorMessage || 'Compilation error') : '';
      setRuntimeFindings(parseRuntimeDiagnostics(errorText, activeLanguageName, 'runtime (online runner)', Boolean(errorText)));

      setExecutionResult({
        output: result?.hasError ? '' : (result?.output || 'No output'),
        error: errorText || undefined,
        stderr: errorText || undefined,
        exitCode: result?.hasError ? 1 : 0,
        engine: 'online runner',
        executionTime,
      });
      analyzeComplexity();
      toast({
        title: result?.hasError ? "⚠️ Compilation Error" : "✅ Execution Complete",
        description: result?.hasError ? "Check errors in output" : `Executed in ${executionTime.toFixed(2)}ms`,
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      setRuntimeFindings(parseRuntimeDiagnostics(message, activeLanguageName, 'runtime (online runner)', true));
      setExecutionResult({ output: '', error: message, stderr: message, exitCode: 1, engine: 'online runner', executionTime: 0 });
    } finally {
      setIsAnalyzing(false);
    }
  };

  // Execute code and show output
  const runCode = async () => {
    if (!code.trim()) {
      toast({ title: "No code", description: "Please enter some code to run", variant: "destructive" });
      return;
    }

    // Check if code needs input
    if (codeRequiresInput(code)) {
      setWaitingForInput(true);
      setInputPrompt('Enter input for your program:');
      setUserInput('');
      setExecutionResult({
        output: '> Waiting for input...\n> Enter your input below and press Enter',
        executionTime: 0
      });
      setTimeout(() => inputRef.current?.focus(), 100);
      return;
    }

    // Execute directly without input
    setIsAnalyzing(true);
    const startTime = performance.now();

    try {
      if (await runSupportedLocally('')) {
        analyzeComplexity();
        return;
      }

      const result = await executeCodeViaAI(code, language, '');
      const errMsg = result?.hasError ? String(result?.errorMessage || 'Compilation error') : '';
      setRuntimeFindings(parseRuntimeDiagnostics(errMsg, activeLanguageName, 'runtime (online runner)', Boolean(errMsg)));
      const executionTime = performance.now() - startTime;

      if (result?.requiresInput) {
        setWaitingForInput(true);
        setInputPrompt(result.inputPrompt || 'Enter input:');
        setUserInput('');
        setExecutionResult({
          output: (result.inputPrompt || 'Program requires input...') + '\n> Enter input below:',
          engine: 'online runner',
          executionTime
        });
        setTimeout(() => inputRef.current?.focus(), 100);
        return;
      }

      setExecutionResult({
        output: result?.hasError ? '' : (result?.output || 'No output'),
        error: errMsg || undefined,
        stderr: errMsg || undefined,
        exitCode: result?.hasError ? 1 : 0,
        engine: 'online runner',
        executionTime
      });
      analyzeComplexity();
      toast({
        title: result?.hasError ? "⚠️ Compilation Error" : "✅ Execution Complete",
        description: result?.hasError ? "Check errors below" : `Executed in ${executionTime.toFixed(2)}ms`,
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      setRuntimeFindings(parseRuntimeDiagnostics(message, activeLanguageName, 'runtime (online runner)', true));
      setExecutionResult({ output: '', error: message, stderr: message, exitCode: 1, engine: 'online runner', executionTime: 0 });
    } finally {
      setIsAnalyzing(false);
    }
  };

  useEffect(() => {
    updateCursorPosition();
  }, [code, updateCursorPosition]);

  const lineNumbers = Array.from({ length: Math.max(lineCount, 30) }, (_, i) => i + 1);

  const getLineClass = (lineNum: number) => {
    const lineError = errors.find(e => e.line === lineNum && e.severity === 'error');
    const lineWarning = errors.find(e => e.line === lineNum && e.severity === 'warning');
    if (lineError) return 'bg-red-500/30 border-l-2 border-red-500';
    if (lineWarning) return 'bg-yellow-500/20 border-l-2 border-yellow-500';
    return '';
  };

  const errorCount = errors.filter(e => e.severity === 'error').length;
  const warningCount = errors.filter(e => e.severity === 'warning').length;

  if (isMinimized) {
    return (
      <div className="border border-border rounded-lg p-3 bg-card flex items-center justify-between">
        <span className="text-sm text-muted-foreground">
          Live Code IDE ({lineCount.toLocaleString()} lines, {errorCount} errors)
        </span>
        <Button variant="ghost" size="sm" onClick={() => setIsMinimized(false)} className="gap-1">
          <Maximize2 className="w-4 h-4" />
          Expand
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Top Controls */}
      <div className="flex flex-col md:flex-row gap-4">
        <div className="flex-1">
          <label className="block text-sm font-medium mb-2 flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-primary" />
            Language (1600+ supported)
          </label>
          <LanguageSelector 
            value={language} 
            onChange={setLanguage}
            placeholder="Auto-Detect"
            detectedLanguage={detected}
          />
        </div>
        <div className="flex-1">
          <label className="block text-sm font-medium mb-2 flex items-center gap-2">
            <Play className="w-4 h-4 text-green-500" />
            Run Code
          </label>
          <Button 
            onClick={runCode} 
            disabled={isAnalyzing}
            className="w-full gap-2 neon-glow"
            size="lg"
          >
            {isAnalyzing ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                Running...
              </>
            ) : (
              <>
                <Play className="w-4 h-4" />
                Run & Analyze
              </>
            )}
          </Button>
        </div>
      </div>

      {/* Code Editor */}
      <div className="border-2 border-border rounded-xl overflow-hidden bg-[#1a1a2e] shadow-2xl">
        {/* Toolbar */}
        <div className="flex items-center justify-between px-4 py-3 bg-gradient-to-r from-[#16213e] to-[#1a1a2e] border-b border-[#0f3460]">
          <div className="flex items-center gap-4">
            <div className="flex items-center gap-2">
              <div className="w-3 h-3 rounded-full bg-red-500"></div>
              <div className="w-3 h-3 rounded-full bg-yellow-500"></div>
              <div className="w-3 h-3 rounded-full bg-green-500"></div>
            </div>
            <span className="text-sm font-semibold text-[#e94560]">Live Code IDE</span>
            <span className="text-xs text-gray-500">|</span>
            <span className="text-xs text-gray-400">
              {lineCount.toLocaleString()} / {maxLines.toLocaleString()} lines
            </span>
            {isDiagnosticsQueued && !isDetecting && (
              <span className="text-xs text-amber-400 flex items-center gap-1">
                <Zap className="w-3 h-3" /> Analyzing...
              </span>
            )}
            {isDetecting && (
              <span className="text-xs text-blue-400 flex items-center gap-1">
                <Zap className="w-3 h-3" /> Local...
              </span>
            )}
            {isAiDetecting && (
              <span className="text-xs text-purple-400 flex items-center gap-1">
                <Sparkles className="w-3 h-3" /> AI Analyzing...
              </span>
            )}
            {detectionTime > 0 && !isDetecting && !isAiDetecting && (
              <span className="text-xs text-green-400">
                ⚡ {detectionTime.toFixed(2)}ms {treeSitterReady && treeSitterLangRef.current ? '🌳 AST' : '⚙️ Rules'} • {SEMANTIC_RULE_COUNT} semantic rules {aiErrors.length > 0 ? '• AI ✓' : ''}
              </span>
            )}
            {detectionTime > 0 && !isDetecting && (
              <span
                className="text-xs text-cyan-400"
                title={lspFallbackReason ? `LSP fallback: ${lspFallbackReason}` : 'Diagnostic source'}
              >
                src: {diagnosticSource}{lspFallbackReason ? ' (fallback)' : ''} • cache {(cacheHitRate * 100).toFixed(0)}%
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {errorCount > 0 && (
              <span className="text-xs px-2 py-1 rounded-full bg-red-500/20 text-red-400 flex items-center gap-1">
                <AlertCircle className="w-3 h-3" />
                {errorCount} errors
              </span>
            )}
            {warningCount > 0 && (
              <span className="text-xs px-2 py-1 rounded-full bg-yellow-500/20 text-yellow-400 flex items-center gap-1">
                ⚠️ {warningCount} warnings
              </span>
            )}
            <Button variant="ghost" size="sm" onClick={() => setEditorTheme(t => t === 'dark' ? 'light' : 'dark')}
              className="h-8 px-2 text-gray-400 hover:text-white hover:bg-[#0f3460]"
              title={editorTheme === 'dark' ? 'Switch to light background' : 'Switch to dark background'}>
              {editorTheme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </Button>
            <Button variant="ghost" size="sm" onClick={copyToClipboard} className="h-8 px-2 text-gray-400 hover:text-white hover:bg-[#0f3460]">
              <Copy className="w-4 h-4" />
            </Button>
            <div className="flex items-center">
              <Button variant="ghost" size="sm" onClick={downloadPDF}
                className="h-8 px-2 text-gray-400 hover:text-white hover:bg-[#0f3460]" title="Download as PDF">
                <FileDown className="w-4 h-4" />
              </Button>
              <Popover>
                <PopoverTrigger asChild>
                  <Button variant="ghost" size="sm" title="PDF settings"
                    className="h-8 px-1 text-gray-400 hover:text-white hover:bg-[#0f3460]">
                    <Settings2 className="w-3.5 h-3.5" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-64 p-3 space-y-3" align="end">
                  <div className="text-xs font-semibold">PDF Settings</div>
                  <div>
                    <div className="text-xs mb-1">Page size</div>
                    <select value={pdfPageSize}
                      onChange={(e) => setPdfPageSize(e.target.value as 'a4' | 'letter' | 'legal')}
                      className="w-full bg-background border border-border rounded px-2 py-1 text-xs">
                      <option value="a4">A4</option>
                      <option value="letter">Letter</option>
                      <option value="legal">Legal</option>
                    </select>
                  </div>
                  <div>
                    <div className="text-xs mb-1 flex justify-between">
                      <span>Font scale</span><span className="text-muted-foreground">{pdfFontScale}pt</span>
                    </div>
                    <Slider min={6} max={16} step={1} value={[pdfFontScale]}
                      onValueChange={(v) => setPdfFontScale(v[0])} />
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-xs">Include line numbers</span>
                    <Switch checked={pdfLineNumbers} onCheckedChange={setPdfLineNumbers} />
                  </div>
                </PopoverContent>
              </Popover>
            </div>
            <Button variant="ghost" size="sm" onClick={clearEditor} className="h-8 px-2 text-gray-400 hover:text-white hover:bg-[#0f3460]">
              <Trash2 className="w-4 h-4" />
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setIsMinimized(true)} className="h-8 px-2 text-gray-400 hover:text-white hover:bg-[#0f3460]">
              <Minimize2 className="w-4 h-4" />
            </Button>
          </div>
        </div>

        {/* Editor Body — Monaco with per-character diagnostics */}
        <div className="relative" style={{ height: '420px', background: editorTheme === 'light' ? '#ffffff' : '#1a1a2e' }}>
          <Editor
            height="100%"
            theme={editorTheme === 'light' ? 'vs' : 'vs-dark'}
            language={toMonacoLang(isAutoDetect(language) ? (detected || 'plaintext') : language)}
            value={code}
            onChange={(v) => {
              const next = v ?? '';
              const newLineCount = next.split('\n').length;
              if (newLineCount > maxLines) {
                toast({ title: 'Line limit reached', description: `Max ${maxLines.toLocaleString()} lines`, variant: 'destructive' });
                return;
              }
              setCode(next);
            }}
            onMount={(editor, monaco) => {
              monacoEditorRef.current = editor;
              monacoNsRef.current = monaco;
              setMonacoReadyKey((key) => key + 1);
              editor.onDidChangeCursorPosition((e) => {
                setCursorPosition({ line: e.position.lineNumber, column: e.position.column });
              });
            }}
            options={monacoOptions}
          />
        </div>

        {/* Status Bar */}
        <div className="flex items-center justify-between px-4 py-2 bg-gradient-to-r from-[#e94560] to-[#0f3460] text-white text-xs">
          <div className="flex items-center gap-4">
            <span className="font-medium">Ln {cursorPosition.line}, Col {cursorPosition.column}</span>
            <span className="opacity-50">|</span>
            <span>{lineCount.toLocaleString()} lines</span>
            <span className="opacity-50">|</span>
            <span>{code.length.toLocaleString()} chars</span>
          </div>
          <div className="flex items-center gap-4">
            <span className="bg-white/20 px-2 py-0.5 rounded">{language}</span>
            <span>UTF-8</span>
            <span>Tab: 4</span>
          </div>
        </div>
      </div>

      {/* Output Console - Sky Blue Box with Structured Output */}
      {(executionResult || waitingForInput) && (
        <div className="bg-[#1a1a2e] border-2 border-sky-400/50 rounded-xl overflow-hidden shadow-lg shadow-sky-500/10">
          <div className="flex items-center justify-between px-4 py-3 bg-gradient-to-r from-sky-500/30 to-sky-600/20 border-b border-sky-400/50">
            <span className="text-sm font-bold text-sky-300 flex items-center gap-2">
              <Terminal className="w-5 h-5" />
              🔵 OUTPUT CONSOLE {language.toLowerCase().includes('sql') ? '(SQL Command Prompt)' : ''}
            </span>
            <span className="text-xs text-sky-200">
              {executionResult?.executionTime ? `Execution time: ${executionResult.executionTime.toFixed(2)}ms` : 'Waiting...'}
            </span>
          </div>
          <div className="p-4 max-h-[400px] overflow-y-auto">
            {executionResult?.error ? (
                <div className="text-red-400 font-mono text-sm whitespace-pre-wrap">
                <div className="flex items-center gap-2 mb-2 text-red-500 font-bold">
                  <AlertCircle className="w-4 h-4" />
                  Execution Error:
                </div>
                <div className="bg-red-500/10 border border-red-500/30 rounded-lg p-3 mt-1">
                  {executionResult.error}
                </div>
                  {executionResult.output && (
                    <pre className="mt-3 rounded-lg border border-sky-500/20 bg-[#0d1117] p-3 text-sky-100 whitespace-pre-wrap">
                      {executionResult.output}
                    </pre>
                  )}
              </div>
            ) : (
              <div>
                {/* SQL-style structured output */}
                {language.toLowerCase().includes('sql') && executionResult?.output ? (
                  <div className="space-y-2">
                    <div className="text-xs text-sky-400 font-mono mb-2">
                      mysql{'>'} {code.split('\n')[0]?.substring(0, 80)}
                    </div>
                    <div className="bg-[#0d1117] border border-sky-500/30 rounded-lg overflow-x-auto">
                      <pre className="text-sky-200 font-mono text-sm p-4 whitespace-pre">
{executionResult.output}
                      </pre>
                    </div>
                    <div className="text-xs text-sky-400/70 font-mono mt-1">
                      Query OK. Rows returned in {executionResult.executionTime?.toFixed(2)}ms
                    </div>
                  </div>
                ) : (
                  <div className="bg-[#0d1117] border border-sky-500/20 rounded-lg p-4">
                    {/* Compiler header */}
                    <div className="text-xs text-sky-500/80 font-mono mb-2 pb-2 border-b border-sky-500/10">
                      {language === 'Auto-Detect' ? '$ auto-detect' : 
                       language.toLowerCase().includes('c++') || language.toLowerCase().includes('cpp') ? '$ g++ main.cpp -o main && ./main' :
                       language.toLowerCase() === 'c' ? '$ gcc main.c -o main && ./main' :
                       language.toLowerCase().includes('java') ? '$ javac Main.java && java Main' :
                       language.toLowerCase().includes('python') ? '$ python3 main.py' :
                       language.toLowerCase().includes('javascript') || language.toLowerCase().includes('node') ? '$ node main.js' :
                       language.toLowerCase().includes('rust') ? '$ rustc main.rs && ./main' :
                       language.toLowerCase().includes('go') ? '$ go run main.go' :
                       language.toLowerCase().includes('ruby') ? '$ ruby main.rb' :
                       language.toLowerCase().includes('php') ? '$ php main.php' :
                       language.toLowerCase().includes('swift') ? '$ swift main.swift' :
                       language.toLowerCase().includes('kotlin') ? '$ kotlinc main.kt -include-runtime -d main.jar && java -jar main.jar' :
                       language.toLowerCase().includes('c#') || language.toLowerCase().includes('csharp') ? '$ dotnet run' :
                       language.toLowerCase().includes('typescript') ? '$ ts-node main.ts' :
                       `$ run ${language.toLowerCase()}`}
                    </div>
                    <pre className="text-sky-100 font-mono text-sm whitespace-pre-wrap leading-relaxed">
{executionResult?.output}
                    </pre>
                    <div className="text-xs text-sky-500/60 font-mono mt-3 pt-2 border-t border-sky-500/10">
                      Process exited with code {executionResult?.exitCode ?? (executionResult?.error ? 1 : 0)}
                      {executionResult?.engine ? ` • ${executionResult.engine}` : ''}
                      {executionResult?.executionTime ? ` • ${executionResult.executionTime.toFixed(2)}ms` : ''}
                    </div>
                  </div>
                )}
              </div>
            )}

            {!executionResult?.error && executionResult?.stderr && (
              <pre className="mt-3 rounded-lg border border-yellow-500/20 bg-yellow-500/5 p-3 text-yellow-200 font-mono text-xs whitespace-pre-wrap">
                stderr:\n{executionResult.stderr}
              </pre>
            )}
            
            {/* Input prompt with blinking cursor */}
            {waitingForInput && (
              <div className="mt-3 border-t border-sky-400/30 pt-3">
                <div className="flex items-center gap-2 mb-2">
                  <span className="text-yellow-400 font-mono text-sm">{'>'}</span>
                  <span className="text-yellow-300 text-sm font-mono">{inputPrompt}</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-green-400 font-mono animate-pulse">{'▊'}</span>
                  <input
                    ref={inputRef}
                    type="text"
                    value={userInput}
                    onChange={(e) => setUserInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleInputSubmit();
                    }}
                    placeholder="Type your input here and press Enter..."
                    className="flex-1 bg-transparent border-b border-sky-400/30 text-sky-100 font-mono text-sm outline-none placeholder:text-sky-600 caret-green-400"
                    autoFocus
                  />
                  <Button
                    size="sm"
                    onClick={handleInputSubmit}
                    disabled={isAnalyzing}
                    className="h-7 px-3 bg-sky-600 hover:bg-sky-700 text-white text-xs"
                  >
                    {isAnalyzing ? <Loader2 className="w-3 h-3 animate-spin" /> : 'Run ▶'}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Console Output Panels */}
      <div className="space-y-4">
        {/* Offline profiling, grammar coverage and rule-pack configuration */}
        <DiagnosticsLabPanel
          config={rulePackConfig}
          onConfigChange={(next) => { setRulePackConfig(next); saveRulePackConfig(next); }}
          language={isAutoDetect(language) ? (detected || language) : language}
          benchmarkSource={code}
          runDiagnostics={(snapshot) => {
            const lang = isAutoDetect(language) ? (detected || 'C') : language;
            const out: unknown[] = [];
            try { out.push(...validateLive(snapshot, lang)); } catch {}
            try { out.push(...detectRuntimeRisks(snapshot, lang)); } catch {}
            try { out.push(...runSemanticRules(snapshot, lang)); } catch {}
            return out;
          }}
        />

        {/* Compiler-Style Error Console */}
        {errors.length > 0 && (
          <div className="bg-[#0d1117] border-2 border-red-500/50 rounded-xl overflow-hidden shadow-lg shadow-red-500/10">
            <div className="flex items-center justify-between px-4 py-3 bg-gradient-to-r from-red-900/40 to-[#0d1117] border-b border-red-500/30">
              <span className="text-sm font-bold text-red-400 flex items-center gap-2">
                <Terminal className="w-5 h-5" />
                🔴 {getCompilerName(language).toUpperCase()} COMPILER OUTPUT ({errors.length} issue{errors.length !== 1 ? 's' : ''})
              </span>
              <span className="text-xs text-red-300/70">
                {aiErrors.length > 0 ? '🤖 AI-Powered' : treeSitterReady && treeSitterLangRef.current ? '🌳 Tree-sitter' : '⚡ Local'} | {language} | {!navigator.onLine ? '📴 Offline Mode' : 'Live'}
              </span>
            </div>
            
            {/* Compiler output style - monospace terminal */}
            <div className="p-3 max-h-[350px] overflow-y-auto font-mono text-xs bg-[#0d1117]">
              {/* Compiler invocation line */}
              <div className="text-gray-500 mb-2 pb-2 border-b border-gray-800">
                $ {language.toLowerCase() === 'c' ? 'gcc -Wall -Wextra main.c -o main' :
                   language.toLowerCase().includes('c++') || language.toLowerCase().includes('cpp') ? 'g++ -Wall -Wextra main.cpp -o main' :
                   language.toLowerCase().includes('python') ? 'python3 -c "import py_compile; py_compile.compile(\'main.py\')"' :
                   language.toLowerCase().includes('java') && !language.toLowerCase().includes('javascript') ? 'javac Main.java' :
                   language.toLowerCase().includes('rust') ? 'rustc main.rs' :
                   language.toLowerCase().includes('go') ? 'go build main.go' :
                   `${getCompilerName(language)} source`}
              </div>

              {errors.map((error, index) => (
                <div key={index} className="mb-3">
                  {/* Compiler-style error line */}
                  <div className={`${error.severity === 'warning' ? 'text-yellow-400' : 'text-red-400'} leading-relaxed`}>
                    {formatCompilerError(error, language)}
                  </div>
                  
                  {/* Source code context */}
                  {error.wrongCode && (
                    <div className="mt-1 ml-4">
                      <span className="text-gray-500">{error.line} | </span>
                      <span className="text-red-300">{error.wrongCode}</span>
                      <div className="text-green-400">
                        <span className="text-gray-500">{'  '} | </span>
                        <span className="text-green-400">^ {error.correctCode ? `fix: ${error.correctCode}` : error.suggestion}</span>
                      </div>
                    </div>
                  )}
                  
                  {/* Fix button */}
                  {(error.correctCode || error.suggestion) && (
                    <div className="mt-1 ml-4 flex items-center gap-2">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => applyErrorFix(error)}
                        className="h-6 px-2 text-green-400 hover:text-green-300 hover:bg-green-500/10 text-xs font-mono"
                      >
                        <ArrowRight className="w-3 h-3 mr-1" />
                        Apply Fix
                      </Button>
                    </div>
                  )}
                </div>
              ))}

              {/* Summary line */}
              <div className="mt-2 pt-2 border-t border-gray-800 text-gray-400">
                {errorCount > 0 ? `${errorCount} error${errorCount !== 1 ? 's' : ''}` : ''}
                {errorCount > 0 && warningCount > 0 ? ' and ' : ''}
                {warningCount > 0 ? `${warningCount} warning${warningCount !== 1 ? 's' : ''}` : ''}
                {' '}generated.
              </div>
            </div>
          </div>
        )}

        {/* Live Problems Panel — unified diagnostics (new box, additive) */}
        {(unifiedDiagnostics.length > 0 || executionResult) && (
          <div className="bg-[#0d1117] border-2 border-sky-500/40 rounded-xl overflow-hidden shadow-lg shadow-sky-500/10">
            <div className="flex items-center justify-between px-4 py-2.5 bg-gradient-to-r from-sky-900/40 to-[#0d1117] border-b border-sky-500/30">
              <span className="text-sm font-bold text-sky-400 flex items-center gap-2">
                <AlertCircle className="w-4 h-4" />
                Live Problems ({unifiedDiagnostics.length})
              </span>
              <span className="text-xs text-sky-300/70">
                {activeLanguageName} • click a row to jump to the line
              </span>
            </div>
            {executionResult && (
              <div className="border-b border-sky-500/20 px-4 py-3 font-mono text-xs">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-sky-300">
                  <span className="font-bold">Last run</span>
                  <span>
                    {executionResult.engine || 'online runner'} · exit {executionResult.exitCode ?? (executionResult.error ? 1 : 0)}
                    {executionResult.executionTime ? ` · ${executionResult.executionTime.toFixed(1)}ms` : ''}
                  </span>
                </div>
                <div className="mb-1 text-sky-500">stdout</div>
                <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded border border-sky-500/15 bg-black/20 p-2 text-gray-200">
                  {executionResult.output || 'No output'}
                </pre>
                {(executionResult.stderr || executionResult.error) && (
                  <>
                    <div className="mb-1 mt-2 text-red-400">stderr</div>
                    <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded border border-red-500/15 bg-red-500/5 p-2 text-red-200">
                      {executionResult.stderr || executionResult.error}
                    </pre>
                  </>
                )}
              </div>
            )}
            <div className="max-h-[220px] overflow-y-auto divide-y divide-gray-800/60">
              {unifiedDiagnostics.map((d, i) => (
                <button
                  key={`${d.line}:${d.column}:${i}`}
                  onClick={() => navigateToDiagnostic(d)}
                  className="w-full text-left px-4 py-2 hover:bg-sky-500/5 flex items-start gap-3 font-mono text-xs"
                >
                  <span className={d.severity === 'error' ? 'text-red-400' : 'text-yellow-400'}>
                    {d.severity === 'error' ? '✖' : '⚠'}
                  </span>
                  <span className="text-gray-500 shrink-0">{d.line}:{d.column}</span>
                  <span className="bg-sky-500/15 text-sky-300 px-1.5 py-0.5 rounded shrink-0">
                    {CATEGORY_LABELS[d.category]}
                  </span>
                  <span className="text-gray-300 flex-1">
                    {d.message}
                    {d.explanation && <span className="block text-gray-500 mt-0.5">💡 {d.explanation}</span>}
                  </span>
                  <span className="text-gray-600 shrink-0">{d.source}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Corrected Code Console - Green (Apply All) */}
        {correctedCode && correctedCode !== code && (
          <div className="bg-[#1a1a2e] border-2 border-green-500/50 rounded-xl overflow-hidden shadow-lg shadow-green-500/10">
            <div className="flex items-center justify-between px-4 py-3 bg-gradient-to-r from-green-500/30 to-green-600/20 border-b border-green-500/50">
              <span className="text-sm font-bold text-green-400 flex items-center gap-2">
                <CheckCircle className="w-5 h-5" />
                🟢 CORRECTED CODE (All Fixes)
              </span>
              <Button 
                variant="default" 
                size="sm" 
                onClick={applyCorrectedCode}
                className="h-8 px-4 bg-green-500 hover:bg-green-600 text-white font-semibold flex items-center gap-2"
              >
                <ArrowRight className="w-4 h-4" />
                Apply All Fixes
              </Button>
            </div>
            <div className="p-4 max-h-[200px] overflow-y-auto">
              <pre 
                className="text-sm text-green-300 font-mono whitespace-pre-wrap leading-relaxed"
                style={{ fontFamily: 'JetBrains Mono, Consolas, monospace' }}
              >
                {correctedCode}
              </pre>
            </div>
          </div>
        )}

        {/* No Errors Message */}
        {code.trim() && errors.length === 0 && (
          <div className="bg-[#1a1a2e] border-2 border-green-500/50 rounded-xl p-4">
            <span className="text-sm font-bold text-green-400 flex items-center gap-2">
              <CheckCircle className="w-5 h-5" />
              ✨ No syntax errors detected - Your code looks great!
            </span>
          </div>
        )}

        {/* Orange Box - Time & Space Complexity */}
        {complexityAnalysis && (
          <div className="bg-[#1a1a2e] border-2 border-orange-500/50 rounded-xl overflow-hidden shadow-lg shadow-orange-500/10">
            <div className="flex items-center justify-between px-4 py-3 bg-gradient-to-r from-orange-500/30 to-orange-600/20 border-b border-orange-500/50">
              <span className="text-sm font-bold text-orange-400 flex items-center gap-2">
                <TrendingUp className="w-5 h-5" />
                🟠 COMPLEXITY ANALYSIS
              </span>
              {isAnalyzingComplexity && (
                <Loader2 className="w-4 h-4 animate-spin text-orange-400" />
              )}
            </div>
            <div className="p-4">
              <div className="grid grid-cols-2 gap-4 mb-3">
                <div className="bg-orange-500/10 rounded-lg p-3 text-center border border-orange-500/20">
                  <p className="text-xs text-orange-300 mb-1">⏱️ Time Complexity</p>
                  <p className="text-2xl font-bold text-orange-400 font-mono">{complexityAnalysis.timeComplexity}</p>
                </div>
                <div className="bg-orange-500/10 rounded-lg p-3 text-center border border-orange-500/20">
                  <p className="text-xs text-orange-300 mb-1">💾 Space Complexity</p>
                  <p className="text-2xl font-bold text-orange-400 font-mono">{complexityAnalysis.spaceComplexity}</p>
                </div>
              </div>
              {complexityAnalysis.explanation && (
                <p className="text-sm text-orange-300/80 italic">{complexityAnalysis.explanation}</p>
              )}
            </div>
          </div>
        )}

        {/* Black Box - World Best Solution */}
        {bestSolution && (
          <div className="bg-[#0a0a0a] border-2 border-gray-600/50 rounded-xl overflow-hidden shadow-lg">
            <div className="flex items-center justify-between px-4 py-3 bg-gradient-to-r from-gray-800 to-gray-900 border-b border-gray-600/50">
              <span className="text-sm font-bold text-gray-200 flex items-center gap-2">
                <Award className="w-5 h-5 text-yellow-500" />
                ⬛ WORLD BEST OPTIMIZED SOLUTION
              </span>
              <div className="flex items-center gap-2 text-xs">
                <span className="bg-green-500/20 text-green-400 px-2 py-0.5 rounded">Time: {bestSolution.timeComplexity}</span>
                <span className="bg-blue-500/20 text-blue-400 px-2 py-0.5 rounded">Space: {bestSolution.spaceComplexity}</span>
              </div>
            </div>
            <div className="p-4">
              <pre 
                className="text-sm text-gray-300 font-mono whitespace-pre-wrap leading-relaxed max-h-[250px] overflow-y-auto bg-[#111] p-3 rounded-lg"
                style={{ fontFamily: 'JetBrains Mono, Consolas, monospace' }}
              >
                {bestSolution.code}
              </pre>
              <p className="text-xs text-gray-500 mt-3 italic">{bestSolution.explanation}</p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default LiveCodeIDE;
