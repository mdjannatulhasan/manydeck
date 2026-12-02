// Static (never executing) parsing of shell rc files, functions and wrapper scripts.
import * as path from 'node:path';
import type { ToolKind } from '../shared/types.js';

export type ShellKind = 'posix' | 'fish' | 'powershell' | 'batch';

export interface ParseCtx {
  home: string;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
}

export interface ShellDef {
  name: string;
  kind: 'alias' | 'function';
  body: string;
  shell: ShellKind;
  /** simple variables known at definition time (file-level assignments) */
  locals: Record<string, string>;
}

export interface ParsedFile {
  defs: ShellDef[];
  /** raw (unexpanded) paths from `source`/`.` statements */
  sources: string[];
  /** file-level exported variables (expanded) */
  exports: Record<string, string>;
}

export interface Invocation {
  tool: ToolKind;
  /** command word as written (expanded) */
  command: string;
  args: string[];
  env: Record<string, string>;
}

export const KNOWN_TOOLS: ToolKind[] = ['claude', 'codex', 'gemini', 'aider', 'opencode', 'cursor-agent'];

const NPX_PACKAGES: Record<string, ToolKind> = {
  '@anthropic-ai/claude-code': 'claude',
  '@openai/codex': 'codex',
  '@google/gemini-cli': 'gemini',
  'opencode-ai': 'opencode',
};

export function toolFromWord(word: string): ToolKind | undefined {
  const base = word
    .split(/[\\/]/)
    .pop()!
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|ps1|sh|com)$/, '');
  return (KNOWN_TOOLS as string[]).includes(base) ? (base as ToolKind) : undefined;
}

export function shellKindForFile(file: string): ShellKind {
  const lower = file.toLowerCase();
  if (lower.endsWith('.ps1') || lower.endsWith('.psm1')) return 'powershell';
  if (lower.endsWith('.fish') || /[\\/]fish[\\/]/.test(lower)) return 'fish';
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) return 'batch';
  return 'posix';
}

// ---------------------------------------------------------------------------
// variable expansion

export function lookupEnv(env: Record<string, string | undefined>, name: string, platform: NodeJS.Platform): string | undefined {
  if (env[name] !== undefined) return env[name];
  if (platform === 'win32') {
    const lower = name.toLowerCase();
    for (const k of Object.keys(env)) if (k.toLowerCase() === lower) return env[k];
  }
  return undefined;
}

function resolveVar(name: string, ctx: ParseCtx, locals: Record<string, string>): string | undefined {
  if (locals[name] !== undefined) return locals[name];
  const upper = name.toUpperCase();
  if (upper === 'HOME' || upper === 'USERPROFILE') return ctx.home;
  const fromEnv = lookupEnv(ctx.env, name, ctx.platform);
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  if (upper === 'XDG_CONFIG_HOME') return path.join(ctx.home, '.config');
  if (upper === 'APPDATA') return path.join(ctx.home, 'AppData', 'Roaming');
  if (upper === 'LOCALAPPDATA') return path.join(ctx.home, 'AppData', 'Local');
  return undefined;
}

/** Expand ~, $HOME, ${HOME}, $env:USERPROFILE, %USERPROFILE%, ${VAR:-default}. Unknown variables are left as written. */
export function expandVars(raw: string, ctx: ParseCtx, locals: Record<string, string> = {}): string {
  let s = raw;
  s = s.replace(/^~(?=$|[\\/])/, ctx.home);
  // PowerShell: $env:NAME / ${env:NAME}
  s = s.replace(/\$\{?env:([A-Za-z_][A-Za-z0-9_]*)\}?/gi, (m, n: string) => resolveVar(n, ctx, locals) ?? m);
  // ${VAR}, ${VAR:-default}, ${VAR-default}
  s = s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?[-=]([^}]*))?\}/g, (m, n: string, def: string | undefined) => {
    const v = resolveVar(n, ctx, locals);
    if (v !== undefined) return v;
    return def !== undefined ? expandVars(def, ctx, locals) : m;
  });
  // %VAR%
  s = s.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, n: string) => resolveVar(n, ctx, locals) ?? m);
  // $VAR
  s = s.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, n: string) => resolveVar(n, ctx, locals) ?? m);
  // "~" inside e.g. VAR=a:~/b is intentionally not expanded
  return s;
}

// ---------------------------------------------------------------------------
// tokenising

export function tokenize(s: string, shell: ShellKind): string[] {
  const out: string[] = [];
  let cur = '';
  let has = false;
  const push = () => {
    if (has) out.push(cur);
    cur = '';
    has = false;
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      push();
      continue;
    }
    if (c === "'" && shell !== 'batch') {
      has = true;
      i++;
      while (i < s.length) {
        const d = s[i]!;
        if (d === "'") {
          if (shell === 'powershell' && s[i + 1] === "'") {
            cur += "'";
            i += 2;
            continue;
          }
          break;
        }
        if (shell === 'fish' && d === '\\' && (s[i + 1] === "'" || s[i + 1] === '\\')) {
          cur += s[i + 1];
          i += 2;
          continue;
        }
        cur += d;
        i++;
      }
      continue;
    }
    if (c === '"') {
      has = true;
      i++;
      while (i < s.length) {
        const d = s[i]!;
        if (d === '"') {
          if (shell === 'powershell' && s[i + 1] === '"') {
            cur += '"';
            i += 2;
            continue;
          }
          break;
        }
        if ((shell === 'posix' || shell === 'fish') && d === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1]!)) {
          cur += s[i + 1];
          i += 2;
          continue;
        }
        if (shell === 'powershell' && d === '`' && i + 1 < s.length) {
          cur += s[i + 1];
          i += 2;
          continue;
        }
        cur += d;
        i++;
      }
      continue;
    }
    if (c === '\\' && (shell === 'posix' || shell === 'fish') && i + 1 < s.length) {
      has = true;
      cur += s[i + 1];
      i++;
      continue;
    }
    if (c === '`' && shell === 'powershell' && i + 1 < s.length) {
      has = true;
      cur += s[i + 1];
      i++;
      continue;
    }
    has = true;
    cur += c;
  }
  push();
  return out;
}

/** Split a logical line / body into statements at unquoted ; && || | and newlines. */
export function splitStatements(s: string, shell: ShellKind): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  const flush = () => {
    if (cur.trim()) out.push(cur.trim());
    cur = '';
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quote) {
      cur += c;
      if (quote === '"' && (shell === 'posix' || shell === 'fish') && c === '\\' && i + 1 < s.length) {
        cur += s[++i];
      } else if (quote === '"' && shell === 'powershell' && c === '`' && i + 1 < s.length) {
        cur += s[++i];
      } else if (c === quote) quote = null;
      continue;
    }
    if ((c === "'" && shell !== 'batch') || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    if (c === '\\' && (shell === 'posix' || shell === 'fish') && i + 1 < s.length) {
      cur += c + s[++i];
      continue;
    }
    if (c === '`' && shell === 'powershell' && i + 1 < s.length) {
      cur += c + s[++i];
      continue;
    }
    if (c === '\n' || c === ';') {
      flush();
      continue;
    }
    if (shell === 'batch' && c === '&') {
      flush();
      continue;
    }
    if (shell !== 'batch' && (c === '&' || c === '|')) {
      if (s[i + 1] === c) {
        i++;
        flush();
        continue;
      }
      if (c === '|') {
        flush();
        continue;
      }
      // single & : background marker or redirection (&> / >&)
      const prev = s[i - 1];
      const next = s[i + 1];
      if (prev === '>' || next === '>') {
        cur += c;
        continue;
      }
      flush();
      continue;
    }
    cur += c;
  }
  flush();
  return out;
}

// ---------------------------------------------------------------------------
// logical lines: strip comments, join continuations and multi-line quotes

export function logicalLines(content: string, shell: ShellKind): string[] {
  if (shell === 'batch') return batchLines(content);
  let text = content.replace(/\r\n?/g, '\n');
  if (shell === 'powershell') text = text.replace(/<#[\s\S]*?#>/g, '\n');
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let quoteIdx = -1;
  let curAtOpen = '';
  let linesInQuote = 0;
  const flush = () => {
    if (cur.trim()) out.push(cur);
    cur = '';
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (quote === null) {
      if (c === '\n') {
        flush();
        i++;
        continue;
      }
      if (c === '#') {
        const prev = cur.length ? cur[cur.length - 1]! : ' ';
        if (/[\s;({&|]/.test(prev)) {
          while (i < text.length && text[i] !== '\n') i++;
          continue;
        }
      }
      if ((shell === 'posix' || shell === 'fish') && c === '\\') {
        if (text[i + 1] === '\n') {
          i += 2;
          continue;
        }
        cur += c + (text[i + 1] ?? '');
        i += 2;
        continue;
      }
      if (shell === 'powershell' && c === '`') {
        if (text[i + 1] === '\n') {
          i += 2;
          continue;
        }
        cur += c + (text[i + 1] ?? '');
        i += 2;
        continue;
      }
      if (c === "'" || c === '"') {
        quote = c;
        quoteIdx = i;
        curAtOpen = cur;
        linesInQuote = 0;
        cur += c;
        i++;
        continue;
      }
      cur += c;
      i++;
      continue;
    }
    // inside a quote
    if (c === '\n') {
      linesInQuote++;
      if (linesInQuote > 40) {
        // runaway quote: treat the opener as a literal character and rescan
        cur = curAtOpen + text[quoteIdx];
        i = quoteIdx + 1;
        quote = null;
        continue;
      }
    }
    cur += c;
    if (quote === '"' && (shell === 'posix' || shell === 'fish') && c === '\\' && i + 1 < text.length) {
      cur += text[i + 1];
      i += 2;
      continue;
    }
    if (quote === '"' && shell === 'powershell' && c === '`' && i + 1 < text.length) {
      cur += text[i + 1];
      i += 2;
      continue;
    }
    if (quote === "'" && shell === 'fish' && c === '\\' && i + 1 < text.length) {
      cur += text[i + 1];
      i += 2;
      continue;
    }
    if (c === quote) {
      if (shell === 'powershell' && text[i + 1] === quote) {
        cur += quote;
        i += 2;
        continue;
      }
      quote = null;
    }
    i++;
  }
  if (quote !== null) {
    cur = curAtOpen + (quoteIdx >= 0 ? text.slice(quoteIdx).split('\n')[0]! : '');
  }
  flush();
  return out;
}

function batchLines(content: string): string[] {
  const out: string[] = [];
  let carry = '';
  for (const raw of content.replace(/\r\n?/g, '\n').split('\n')) {
    let line = carry + raw;
    carry = '';
    if (/\^\s*$/.test(line)) {
      carry = line.replace(/\^\s*$/, ' ');
      continue;
    }
    line = line.trim();
    if (!line) continue;
    if (/^@?rem(\s|$)/i.test(line) || line.startsWith('::')) continue;
    out.push(line);
  }
  return out;
}

// ---------------------------------------------------------------------------
// statement analysis

const STRUCT = new Set(['{', '}', '(', ')', 'then', 'do', 'else', 'fi', 'done', 'end', 'begin', 'elif', 'esac', ';;']);
const PASSTHROUGH = /^(\$@|\$\*|\$\{@\}|\$\{\*\}|\$argv(\[[^\]]*\])?|\$\{argv\}|@args|\$args|\$args\[[^\]]*\]|%\*|\$1|\$\{1\}|--%)$/;
const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)\+?=(.*)$/s;
const WRAPPERS = new Set(['command', 'exec', 'builtin', 'nohup', 'noglob', 'nocorrect', 'time', 'call', '&', '.\\', 'start', 'stdbuf']);

type StmtResult = { kind: 'invocation'; inv: Invocation } | { kind: 'assign' } | { kind: 'other' };

interface AnalyzeState {
  env: Record<string, string>; // persistent exports collected so far
  locals: Record<string, string>;
}

function cleanArgs(tokens: string[], ctx: ParseCtx, locals: Record<string, string>): string[] {
  const args: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (PASSTHROUGH.test(t)) continue;
    if (/^\d*[<>]/.test(t) || t === '&' || /^&>/.test(t)) {
      // redirection: drop the target when it is a separate token
      if (/^\d*[<>]+$/.test(t)) i++;
      continue;
    }
    args.push(expandVars(t, ctx, locals));
  }
  return args;
}

function analyzeStatement(stmt: string, shell: ShellKind, ctx: ParseCtx, st: AnalyzeState): StmtResult {
  const other: StmtResult = { kind: 'other' };

  if (shell === 'powershell') {
    const envAssign = /^\$env:([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/is.exec(stmt);
    if (envAssign) {
      const val = tokenize(envAssign[2]!, 'powershell')[0] ?? '';
      st.env[envAssign[1]!] = expandVars(val, ctx, st.locals);
      return { kind: 'assign' };
    }
    const setEnv = /SetEnvironmentVariable\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]*)['"]/i.exec(stmt);
    if (setEnv) {
      st.env[setEnv[1]!] = expandVars(setEnv[2]!, ctx, st.locals);
      return { kind: 'assign' };
    }
    const varAssign = /^\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/s.exec(stmt);
    if (varAssign) {
      const val = tokenize(varAssign[2]!, 'powershell')[0] ?? '';
      st.locals[varAssign[1]!] = expandVars(val, ctx, st.locals);
      return { kind: 'assign' };
    }
  }

  if (shell === 'batch') {
    const m = /^@?set\s+(?:\/a\s+)?"?([A-Za-z_][A-Za-z0-9_]*)=(.*?)"?\s*$/i.exec(stmt);
    if (m) {
      st.env[m[1]!] = expandVars(m[2]!.replace(/^"|"$/g, ''), ctx, st.locals);
      return { kind: 'assign' };
    }
  }

  let tokens = tokenize(stmt, shell);
  let i = 0;
  while (i < tokens.length && STRUCT.has(tokens[i]!)) i++;
  tokens = tokens.slice(i).filter((t) => t !== '}' && t !== ')' && t !== 'fi' && t !== 'done' && t !== 'end');
  i = 0;
  if (!tokens.length) return other;
  if (shell === 'batch') tokens = tokens.map((t) => t.replace(/^@/, ''));

  const pre: Record<string, string> = {};
  let sawPrefix = false;
  for (;;) {
    const t = tokens[i];
    if (t === undefined) {
      if (sawPrefix || Object.keys(pre).length) {
        Object.assign(st.env, pre);
        return { kind: 'assign' };
      }
      return other;
    }
    const m = shell !== 'powershell' && shell !== 'batch' ? ASSIGN.exec(t) : null;
    if (m) {
      pre[m[1]!] = expandVars(m[2]!, ctx, st.locals);
      st.locals[m[1]!] = pre[m[1]!]!;
      sawPrefix = true;
      i++;
      continue;
    }
    if (['export', 'declare', 'typeset', 'local', 'readonly', 'setenv'].includes(t) && shell === 'posix') {
      for (let j = i + 1; j < tokens.length; j++) {
        const a = ASSIGN.exec(tokens[j]!);
        if (a) {
          st.env[a[1]!] = expandVars(a[2]!, ctx, st.locals);
          st.locals[a[1]!] = st.env[a[1]!]!;
        }
      }
      return { kind: 'assign' };
    }
    if (shell === 'fish' && (t === 'set' || t === 'setenv')) {
      if (t === 'setenv') {
        if (tokens[i + 1] && tokens[i + 2] !== undefined) st.env[tokens[i + 1]!] = expandVars(tokens[i + 2]!, ctx, st.locals);
        return { kind: 'assign' };
      }
      let j = i + 1;
      let exported = false;
      while (j < tokens.length && tokens[j]!.startsWith('-')) {
        const flag = tokens[j]!;
        if (/^-[a-zA-Z]*x/.test(flag) || flag === '--export') exported = true;
        j++;
      }
      const name = tokens[j];
      const values = tokens.slice(j + 1).map((v) => expandVars(v, ctx, st.locals));
      if (name) {
        const val = values.join(':');
        st.locals[name] = val;
        if (exported) st.env[name] = val;
      }
      return { kind: 'assign' };
    }
    if (shell === 'batch' && /^set$/i.test(t)) return other;
    if (t === 'env') {
      i++;
      while (i < tokens.length) {
        const f = tokens[i]!;
        if (f === '-u' || f === '-C' || f === '-S') {
          i += 2;
          continue;
        }
        if (f.startsWith('-') && f !== '-') {
          i++;
          continue;
        }
        const a = ASSIGN.exec(f);
        if (a) {
          pre[a[1]!] = expandVars(a[2]!, ctx, st.locals);
          i++;
          continue;
        }
        break;
      }
      sawPrefix = true;
      continue;
    }
    if (WRAPPERS.has(t.toLowerCase())) {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith('-') && shell !== 'powershell') i++;
      continue;
    }
    break;
  }

  const word = tokens[i]!;
  const rest = tokens.slice(i + 1);

  // npx / pnpx / bunx <package> ...
  if (/^(npx|pnpx|bunx)(\.cmd)?$/i.test(path.basename(word))) {
    const lead: string[] = [];
    let j = 0;
    while (j < rest.length && rest[j]!.startsWith('-')) lead.push(rest[j++]!);
    const pkg = rest[j];
    const base = pkg?.replace(/@[^/@]+$/, '');
    const tool = base ? NPX_PACKAGES[base] : undefined;
    if (tool && pkg) {
      return {
        kind: 'invocation',
        inv: {
          tool,
          command: expandVars(word, ctx, st.locals),
          args: [...lead, pkg, ...cleanArgs(rest.slice(j + 1), ctx, st.locals)],
          env: { ...st.env, ...pre },
        },
      };
    }
    return other;
  }

  const tool = toolFromWord(word);
  if (!tool) return other;
  return {
    kind: 'invocation',
    inv: {
      tool,
      command: expandVars(word, ctx, st.locals),
      args: cleanArgs(rest, ctx, st.locals),
      env: { ...st.env, ...pre },
    },
  };
}

/** Find the first known-tool invocation in a function/alias/script body, with the env that precedes it. */
export function analyzeBody(
  body: string,
  shell: ShellKind,
  ctx: ParseCtx,
  locals: Record<string, string> = {},
  alreadyLogical = false,
): Invocation | undefined {
  const lines = alreadyLogical ? [body] : logicalLines(body, shell);
  const st: AnalyzeState = { env: {}, locals: { ...locals } };
  for (const line of lines) {
    for (const stmt of splitStatements(line, shell)) {
      const r = analyzeStatement(stmt, shell, ctx, st);
      if (r.kind === 'invocation') return r.inv;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// file parsing: alias/function definitions, includes, file-level exports

const POSIX_FN_KEYWORD = /^\s*function\s+([^\s(){}'"]+)\s*(?:\(\s*\))?\s*(.*)$/s;
const POSIX_FN_PARENS = /^\s*([A-Za-z_][^\s(){}='"$;&|]*)\s*\(\s*\)\s*(.*)$/s;
const FISH_FN = /^\s*function\s+([^\s;]+)(.*)$/s;
const PS_FN = /^\s*function\s+(?:(?:global|script|local|private):)?([A-Za-z_][\w.-]*)\s*(.*)$/is;

/** Starting after an opening brace (already consumed), return the body and the remainder after the matching close brace. */
function matchBraces(text: string, shell: ShellKind): { body: string; rest: string } | undefined {
  const esc = shell === 'powershell' ? '`' : '\\';
  let depth = 1;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === esc && quote === '"') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === esc) {
      i++;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return { body: text.slice(0, i), rest: text.slice(i + 1) };
    }
  }
  return undefined;
}

export function parseShellFile(content: string, shell: ShellKind, ctx: ParseCtx): ParsedFile {
  const result: ParsedFile = { defs: [], sources: [], exports: {} };
  const lines = logicalLines(content, shell);
  const st: AnalyzeState = { env: {}, locals: {} };

  const addDef = (name: string, kind: 'alias' | 'function', body: string) => {
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.:+-]*$/.test(name)) return;
    result.defs.push({ name, kind, body, shell, locals: { ...st.locals } });
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;

    // --- function definitions (multi-line aware)
    if (shell === 'posix' || shell === 'powershell') {
      const m = shell === 'powershell' ? PS_FN.exec(line) : (POSIX_FN_KEYWORD.exec(line) ?? POSIX_FN_PARENS.exec(line));
      if (m) {
        const name = m[1]!;
        let rest = m[2]!.trim();
        if (shell === 'powershell') rest = rest.replace(/^\([^)]*\)\s*/, '');
        let j = idx;
        // brace on following line(s)
        while (!rest.startsWith('{') && j + 1 < lines.length && rest === '') {
          j++;
          rest = lines[j]!.trim();
        }
        if (rest.startsWith('{')) {
          let acc = rest.slice(1);
          let matched = matchBraces(acc, shell);
          while (!matched && j + 1 < lines.length) {
            j++;
            acc += '\n' + lines[j]!;
            matched = matchBraces(acc, shell);
          }
          if (matched) {
            addDef(name, 'function', matched.body);
            idx = j;
            // anything after the closing brace on the same line is ignored
            continue;
          }
        }
      }
    } else if (shell === 'fish') {
      const m = FISH_FN.exec(line);
      if (m) {
        const name = m[1]!;
        let header = m[2]!;
        let inline = '';
        const semi = header.indexOf(';');
        if (semi >= 0) {
          inline = header.slice(semi + 1);
          header = header.slice(0, semi);
        }
        let depth = 1;
        let body = inline;
        let j = idx;
        const bumps = (l: string) => {
          for (const stmt of splitStatements(l, 'fish')) {
            const first = stmt.split(/\s+/)[0];
            if (['if', 'for', 'while', 'switch', 'begin', 'function'].includes(first!)) depth++;
            else if (first === 'end') depth--;
          }
        };
        bumps(inline);
        while (depth > 0 && j + 1 < lines.length) {
          j++;
          body += '\n' + lines[j]!;
          bumps(lines[j]!);
        }
        addDef(name, 'function', body);
        idx = j;
        continue;
      }
    }

    // --- statements
    for (const stmt of splitStatements(line, shell)) {
      const tokens = tokenize(stmt, shell);
      if (!tokens.length) continue;
      const first = tokens[0]!;

      if (shell === 'powershell') {
        if (/^(set|new)-alias$/i.test(first)) {
          let name: string | undefined;
          let value: string | undefined;
          const positional: string[] = [];
          for (let k = 1; k < tokens.length; k++) {
            const t = tokens[k]!;
            if (/^-name$/i.test(t)) name = tokens[++k];
            else if (/^-value$/i.test(t)) value = tokens[++k];
            else if (t.startsWith('-')) k++;
            else positional.push(t);
          }
          name ??= positional.shift();
          value ??= positional.shift();
          if (name && value) addDef(name, 'alias', value);
          continue;
        }
        if (first === '.' && tokens[1]) {
          result.sources.push(tokens[1]);
          continue;
        }
      } else if (first === 'alias') {
        const parts = tokens.slice(1).filter((t) => !(t.startsWith('-') && !t.includes('=')));
        if (shell === 'fish') {
          if (parts.length === 1 && parts[0]!.includes('=')) {
            const eq = parts[0]!.indexOf('=');
            addDef(parts[0]!.slice(0, eq), 'alias', parts[0]!.slice(eq + 1));
          } else if (parts.length >= 2) {
            addDef(parts[0]!, 'alias', parts.slice(1).join(' '));
          }
        } else {
          for (const p of parts) {
            const eq = p.indexOf('=');
            if (eq > 0) addDef(p.slice(0, eq), 'alias', p.slice(eq + 1));
          }
        }
        continue;
      } else if ((first === 'source' || first === '.') && tokens[1]) {
        result.sources.push(tokens[1]);
        continue;
      } else if (/^(then|do|else)$/.test(first) && (tokens[1] === 'source' || tokens[1] === '.') && tokens[2]) {
        result.sources.push(tokens[2]);
        continue;
      }

      // variable assignments at file level
      const r = analyzeStatement(stmt, shell, ctx, st);
      if (r.kind === 'assign') {
        // st.env holds exports
      }
    }
  }
  result.exports = { ...st.env };
  return result;
}
