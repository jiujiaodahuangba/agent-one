export type HighlightTokenType =
  | 'plain'
  | 'comment'
  | 'string'
  | 'keyword'
  | 'number'
  | 'type'
  | 'decorator'
  | 'function'
  | 'key'
  | 'tag';

export interface HighlightToken {
  type: HighlightTokenType;
  text: string;
}

export interface DiffRenderLine {
  kind: 'meta' | 'hunk' | 'add' | 'del' | 'context';
  text: string;
  oldLine?: number;
  newLine?: number;
}

const LANG_ALIASES: Record<string, string> = {
  ts: 'js', tsx: 'js', typescript: 'js', js: 'js', jsx: 'js', javascript: 'js', mjs: 'js', cjs: 'js',
  java: 'java', kt: 'java', kotlin: 'java', cs: 'java', csharp: 'java', cpp: 'java', c: 'java',
  go: 'go', golang: 'go', rs: 'rust', rust: 'rust', py: 'python', python: 'python',
  sql: 'sql', mysql: 'sql', postgresql: 'sql', pgsql: 'sql',
  json: 'json', jsonc: 'json',
  sh: 'shell', bash: 'shell', zsh: 'shell', shell: 'shell', ps1: 'shell', powershell: 'shell', pwsh: 'shell', cmd: 'shell', bat: 'shell',
  yaml: 'yaml', yml: 'yaml', xml: 'xml', html: 'xml', vue: 'xml', css: 'css', scss: 'css', less: 'css',
  diff: 'diff', patch: 'diff',
};

const KEYWORDS: Record<string, Set<string>> = {
  js: new Set([
    'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
    'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally',
    'for', 'from', 'function', 'if', 'implements', 'import', 'in', 'instanceof', 'interface',
    'let', 'new', 'null', 'of', 'private', 'protected', 'public', 'readonly', 'return',
    'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof',
    'undefined', 'var', 'void', 'while', 'yield', 'as', 'keyof', 'satisfies',
  ]),
  java: new Set([
    'abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char', 'class',
    'const', 'continue', 'default', 'do', 'double', 'else', 'enum', 'extends', 'false',
    'final', 'finally', 'float', 'for', 'if', 'implements', 'import', 'instanceof', 'int',
    'interface', 'long', 'native', 'new', 'null', 'package', 'private', 'protected', 'public',
    'record', 'return', 'sealed', 'short', 'static', 'super', 'switch', 'synchronized',
    'this', 'throw', 'throws', 'transient', 'true', 'try', 'var', 'void', 'volatile', 'while',
  ]),
  go: new Set([
    'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough',
    'false', 'for', 'func', 'go', 'goto', 'if', 'import', 'interface', 'map', 'nil',
    'package', 'range', 'return', 'select', 'struct', 'switch', 'true', 'type', 'var',
  ]),
  rust: new Set([
    'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'else', 'enum', 'extern',
    'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut',
    'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct', 'super', 'trait', 'true',
    'type', 'unsafe', 'use', 'where', 'while',
  ]),
  python: new Set([
    'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del',
    'elif', 'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import',
    'in', 'is', 'lambda', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return',
    'True', 'try', 'while', 'with', 'yield',
  ]),
  sql: new Set([
    'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE',
    'CREATE', 'ALTER', 'DROP', 'TABLE', 'INDEX', 'VIEW', 'JOIN', 'LEFT', 'RIGHT', 'INNER',
    'OUTER', 'ON', 'AS', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'LIKE', 'BETWEEN', 'GROUP',
    'BY', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'DISTINCT', 'UNION', 'ALL', 'CASE', 'WHEN',
    'THEN', 'ELSE', 'END', 'PRIMARY', 'KEY', 'FOREIGN', 'DEFAULT', 'COMMENT', 'ADD', 'COLUMN',
    'EXISTS', 'IF', 'DESC', 'ASC', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'BEGIN', 'COMMIT',
    'ROLLBACK', 'TRUE', 'FALSE',
  ]),
  shell: new Set([
    'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'case', 'esac',
    'function', 'return', 'exit', 'export', 'local', 'set', 'unset', 'echo', 'cd', 'git',
    'mvn', 'mvnw', 'gradle', 'npm', 'npx', 'pnpm', 'yarn', 'node', 'python', 'python3',
    'pytest', 'java', 'javac', 'docker', 'kubectl', 'curl', 'wget', 'mysql', 'psql', 'grep',
    'sed', 'awk', 'true', 'false', 'test', 'clean', 'package', 'install', 'deploy', 'build',
    'run', 'exec', 'commit', 'push', 'pull', 'checkout', 'status', 'diff',
  ]),
};

export function normalizeHighlightLang(lang?: string): string {
  const clean = (lang || '').trim().toLowerCase().replace(/^language-/, '');
  return LANG_ALIASES[clean] || clean;
}

export function isDiffLanguage(lang?: string, code?: string): boolean {
  const normalized = normalizeHighlightLang(lang);
  if (normalized === 'diff') return true;
  if (!normalized && code) {
    return (
      /^diff --git /m.test(code) ||
      (/^---\s+\S+/m.test(code) && /^\+\+\+\s+\S+/m.test(code) && /^@@\s+-\d+/m.test(code))
    );
  }
  return false;
}

export function detectCodeLanguage(code: string): string {
  const text = (code || '').trim();
  if (!text) return '';
  if (isDiffLanguage('', text)) return 'diff';
  if (/^[\[{][\s\S]*[\]}]$/.test(text) && /"[^"]+"\s*:/.test(text)) return 'json';
  if (/^\s*(?:SELECT|INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE)\b/im.test(text)) {
    return 'sql';
  }
  if (/^\s*<[A-Za-z!?][\w:-]*[\s>]/.test(text) && /<\/[A-Za-z][\w:-]*>/.test(text)) return 'xml';
  if (/^\s*(?:\$\s+|PS>\s*)?(?:mvn|git|npm|npx|pnpm|yarn|curl|docker|kubectl|cd|mysql|psql|python|node|java)\b/m.test(text)) {
    return 'shell';
  }
  if (/\b(?:public|private|protected)\s+(?:static\s+)?(?:final\s+)?(?:class|interface|enum|record|void)\b|@[A-Z][A-Za-z0-9_]+|import\s+java\./.test(text)) {
    return 'java';
  }
  if (/^\s*(?:def\s+\w+\s*\(|from\s+[\w.]+\s+import\s+|elif\s+)/m.test(text)) return 'python';
  if (/\b(?:const|let|interface|export\s+(?:default|const|function|type|interface)|import\s+.*\s+from\s+['"])\b|=>/.test(text)) {
    return 'js';
  }
  if (/^[ \t]*[A-Za-z0-9_.-]+:\s+\S+/m.test(text) && !/[;{}]/.test(text)) return 'yaml';
  return '';
}

export function parseUnifiedDiffLines(diffText: string): DiffRenderLine[] {
  const rawLines = (diffText || '').replace(/\r\n/g, '\n').split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
  const result: DiffRenderLine[] = [];
  let oldNum = 0;
  let newNum = 0;
  let inHunk = false;

  for (const line of rawLines) {
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line.startsWith('new file mode ') ||
      line.startsWith('deleted file mode ') ||
      line.startsWith('rename from ') ||
      line.startsWith('rename to ') ||
      line.startsWith('Binary files ')
    ) {
      inHunk = false;
      result.push({ kind: 'meta', text: line });
      continue;
    }

    const hunkMatch = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
    if (hunkMatch) {
      oldNum = Number.parseInt(hunkMatch[1], 10);
      newNum = Number.parseInt(hunkMatch[2], 10);
      inHunk = true;
      result.push({ kind: 'hunk', text: line });
      continue;
    }

    if (inHunk && line.startsWith('+') && !line.startsWith('+++')) {
      result.push({ kind: 'add', text: line, newLine: newNum });
      newNum += 1;
      continue;
    }

    if (inHunk && line.startsWith('-') && !line.startsWith('---')) {
      result.push({ kind: 'del', text: line, oldLine: oldNum });
      oldNum += 1;
      continue;
    }

    if (inHunk && line.startsWith('\\')) {
      result.push({ kind: 'meta', text: line });
      continue;
    }

    if (inHunk) {
      result.push({ kind: 'context', text: line, oldLine: oldNum, newLine: newNum });
      oldNum += 1;
      newNum += 1;
      continue;
    }

    if (line.startsWith('+')) result.push({ kind: 'add', text: line });
    else if (line.startsWith('-')) result.push({ kind: 'del', text: line });
    else result.push({ kind: 'context', text: line });
  }

  return result;
}

function buildLangRegex(lang: string): RegExp | null {
  switch (lang) {
    case 'json':
      return /(?<comment>\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(?<key>"(?:\\.|[^"\\])*"(?=\s*:))|(?<string>"(?:\\.|[^"\\])*")|(?<keyword>\b(?:true|false|null)\b)|(?<number>-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/g;
    case 'yaml':
      return /(?<comment>#[^\n]*)|(?<key>^[ \t]*[A-Za-z0-9_.-]+(?=\s*:))|(?<string>"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(?<keyword>\b(?:true|false|null|yes|no)\b)|(?<number>\b\d+(?:\.\d+)?\b)/gm;
    case 'xml':
      return /(?<comment><!--[\s\S]*?-->)|(?<tag><\/?[A-Za-z][\w:-]*|\/>|>)|(?<key>\b[A-Za-z_:][\w:.-]*(?=\s*=))|(?<string>"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g;
    case 'css':
      return /(?<comment>\/\*[\s\S]*?\*\/)|(?<decorator>@[a-zA-Z-]+)|(?<string>"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(?<key>--?[a-zA-Z][\w-]*(?=\s*:))|(?<number>-?\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|ms|s)?\b|#[0-9a-fA-F]{3,8}\b)/g;
    case 'sql':
      return /(?<comment>--[^\n]*|\/\*[\s\S]*?\*\/)|(?<string>'(?:''|[^'])*'|`[^`]*`)|(?<number>\b\d+(?:\.\d+)?\b)|(?<word>\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
    case 'python':
      return /(?<comment>#[^\n]*)|(?<string>"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(?<decorator>@[A-Za-z_][\w.]*)|(?<number>\b(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b)|(?<func>\b[A-Za-z_]\w*(?=\s*\())|(?<word>\b[A-Za-z_]\w*\b)/g;
    case 'shell':
      return /(?<comment>#[^\n]*)|(?<string>"(?:\\.|[^"\\])*"|'[^']*')|(?<decorator>\$\{?[A-Za-z_]\w*\}?|(?:^|(?<=\s))--?[A-Za-z][\w.=*,-]*)|(?<number>\b\d+\b)|(?<word>\b[A-Za-z_][\w-]*\b)/g;
    case 'js':
    case 'java':
    case 'go':
    case 'rust':
      return /(?<comment>\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(?<string>"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(?<decorator>@[A-Za-z_]\w*)|(?<number>\b(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?[lLfFdD]?)\b)|(?<func>\b[a-z_]\w*(?=\s*\())|(?<word>\b[A-Za-z_$][\w$]*\b)/g;
    default:
      return null;
  }
}

export function tokenizeCode(code: string, lang?: string): HighlightToken[] {
  const normalized = normalizeHighlightLang(lang) || detectCodeLanguage(code);
  if (!code || code.length > 40_000) return [{ type: 'plain', text: code || '' }];
  const regex = buildLangRegex(normalized);
  if (!regex) return [{ type: 'plain', text: code }];

  const kwSet = KEYWORDS[normalized];
  const tokens: HighlightToken[] = [];
  let lastIdx = 0;

  let m: RegExpExecArray | null;
  while ((m = regex.exec(code)) !== null) {
    if (m.index > lastIdx) tokens.push({ type: 'plain', text: code.slice(lastIdx, m.index) });
    const text = m[0];
    const groups = m.groups || {};
    let type: HighlightTokenType = 'plain';

    if (groups.comment) type = 'comment';
    else if (groups.string) type = 'string';
    else if (groups.decorator) type = 'decorator';
    else if (groups.key) type = 'key';
    else if (groups.tag) type = 'tag';
    else if (groups.keyword) type = 'keyword';
    else if (groups.number) type = 'number';
    else if (groups.func) type = kwSet?.has(text) ? 'keyword' : 'function';
    else if (groups.word) {
      if (normalized === 'sql') type = kwSet?.has(text.toUpperCase()) ? 'keyword' : 'plain';
      else if (kwSet?.has(text)) type = 'keyword';
      else if (
        /^[A-Z][A-Za-z0-9_]+$/.test(text) &&
        (normalized === 'js' || normalized === 'java' || normalized === 'go' || normalized === 'rust' || normalized === 'python')
      ) {
        type = 'type';
      }
    }

    tokens.push({ type, text });
    lastIdx = regex.lastIndex;
    if (text.length === 0) regex.lastIndex += 1;
  }

  if (lastIdx < code.length) tokens.push({ type: 'plain', text: code.slice(lastIdx) });
  return tokens;
}
