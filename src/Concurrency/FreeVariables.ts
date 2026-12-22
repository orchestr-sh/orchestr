/**
 * Free-variable analysis for task serialization.
 *
 * JS functions carry their scope chain; there is no structured-clone or
 * serialize hook for captured lexical state (unlike PHP's `use (...)`
 * closures). Before a function task crosses into a child process or worker
 * thread, this scanner determines which identifiers the function *references*
 * without declaring them itself or reading a known global. Those are captures,
 * and serialization fails explicitly rather than letting the child silently
 * resolve the same name against its own globals.
 *
 * The scanner is a tokenizer plus a small binding tracker - deliberately
 * conservative in the direction that never rejects self-contained code:
 *
 * - Captured *data* reads (`() => threshold * 2`, `() => config.key`) are
 *   reported here, before anything is spawned.
 * - Names in positions a scanner cannot disambiguate (method definitions vs.
 *   calls in `foo()`, destructuring defaults) are treated as declared, so
 *   calling a captured *function* instead surfaces as a ReferenceError inside
 *   the child, which the drivers re-throw as a TaskFailedException naming the
 *   task key. Either way the task fails cleanly; nothing answers wrongly.
 */

interface Token {
  type: 'name' | 'punct' | 'string' | 'number' | 'regex' | 'template';
  value: string;
}

/**
 * Reserved words and literals that are never free-variable references.
 */
const KEYWORDS = new Set([
  'as',
  'async',
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'from',
  'function',
  'get',
  'if',
  'implements',
  'import',
  'in',
  'instanceof',
  'interface',
  'let',
  'new',
  'null',
  'of',
  'package',
  'private',
  'protected',
  'public',
  'return',
  'satisfies',
  'set',
  'static',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield',
]);

const IDENTIFIER_START = /[A-Za-z_$\p{L}]/u;
const IDENTIFIER_PART = /[\p{L}\p{Nl}$_\p{N}]/u;
const NUMBER_START = /[0-9]/;

/**
 * Punctuators, longest-first so multi-character operators tokenize whole.
 */
const PUNCTUATORS = [
  '>>>=',
  '...',
  '===',
  '!==',
  '**=',
  '<<=',
  '>>=',
  '>>>',
  '&&=',
  '||=',
  '??=',
  '=>',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '??',
  '?.',
  '++',
  '--',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^=',
  '<<',
  '>>',
  '**',
];

/**
 * Punctuators/keywords after which a `/` opens a regular expression (rather
 * than acting as division).
 */
const REGEX_ALLOWED_AFTER = new Set([
  '(',
  ',',
  '=',
  ':',
  '[',
  '{',
  '}',
  ';',
  '!',
  '&',
  '|',
  '?',
  '??',
  '||',
  '&&',
  '+',
  '-',
  '*',
  '/',
  '%',
  '**',
  '<',
  '>',
  '<=',
  '>=',
  '==',
  '===',
  '!=',
  '!==',
  '=>',
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'await',
  'yield',
]);

/**
 * Tokenize JavaScript source. Handles strings, template literals (including
 * `${}` expression regions), regex literals, comments and numeric separators.
 */
function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  const lastSignificant = (): Token | undefined => tokens[tokens.length - 1];

  const canStartRegex = (): boolean => {
    const prev = lastSignificant();

    if (prev === undefined) {
      return true;
    }

    if (prev.type === 'punct') {
      return REGEX_ALLOWED_AFTER.has(prev.value);
    }

    if (prev.type === 'name') {
      return KEYWORDS.has(prev.value);
    }

    return false;
  };

  const scanString = (quote: string): void => {
    let j = i + 1;

    while (j < source.length) {
      if (source[j] === '\\') {
        j += 2;
        continue;
      }

      if (source[j] === quote) {
        break;
      }

      j++;
    }

    tokens.push({ type: 'string', value: source.slice(i, j + 1) });
    i = j + 1;
  };

  // Tracks `${ ... }` expression regions of template literals: each entry is
  // the count of nested braces opened inside that region. A region's closing
  // `}` (count 0) resumes literal scanning.
  const regionStack: number[] = [];

  /**
   * Scan template literal text starting at a backtick (fresh template) or
   * just past a region-closing `}`. Emits the literal chunk as one token and,
   * at `${`, a `{` punct token so region contents tokenize as code.
   */
  const scanTemplate = (open: boolean): void => {
    let j = i + 1;
    let text = open ? '`' : '}';

    while (j < source.length) {
      if (source[j] === '\\') {
        text += source[j] + (source[j + 1] ?? '');
        j += 2;
        continue;
      }

      if (open && source[j] === '`') {
        tokens.push({ type: 'template', value: `${text}\`` });
        i = j + 1;
        return;
      }

      if (source[j] === '$' && source[j + 1] === '{') {
        tokens.push({ type: 'template', value: text });
        tokens.push({ type: 'punct', value: '{' });
        regionStack.push(0);
        i = j + 2;
        return;
      }

      text += source[j];
      j++;
    }

    // Unterminated template: the rest is literal.
    tokens.push({ type: 'template', value: text });
    i = j;
  };

  const scanRegex = (): void => {
    let j = i + 1;
    let inClass = false;

    while (j < source.length) {
      const ch = source[j];

      if (ch === '\\') {
        j += 2;
        continue;
      }

      if (ch === '[') {
        inClass = true;
      } else if (ch === ']') {
        inClass = false;
      } else if (ch === '/' && !inClass) {
        break;
      }

      j++;
    }

    // Flags
    let k = j + 1;

    while (k < source.length && /[a-z]/.test(source[k])) {
      k++;
    }

    tokens.push({ type: 'regex', value: source.slice(i, k) });
    i = k;
  };

  while (i < source.length) {
    const ch = source[i];

    // Comments
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') {
        i++;
      }
      continue;
    }

    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }

    // Whitespace
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Strings / templates
    if (ch === '"' || ch === "'") {
      scanString(ch);
      continue;
    }

    if (ch === '`') {
      scanTemplate(true);
      continue;
    }

    // A `}` at the end of a template's `${}` region resumes literal scanning
    if (ch === '}' && regionStack.length > 0 && regionStack[regionStack.length - 1] === 0) {
      regionStack.pop();
      scanTemplate(false);
      continue;
    }

    if (ch === '{' && regionStack.length > 0) {
      regionStack[regionStack.length - 1]++;
    }

    if (ch === '}' && regionStack.length > 0) {
      regionStack[regionStack.length - 1]--;
    }

    // Regex vs division
    if (ch === '/' && canStartRegex()) {
      scanRegex();
      continue;
    }

    // Numbers (decimals, hex/binary/octal, exponents, bigint, separators)
    if (NUMBER_START.test(ch) || (ch === '.' && NUMBER_START.test(source[i + 1] ?? ''))) {
      let j = i;

      if (ch === '0' && /[xXbBoO]/.test(source[i + 1] ?? '')) {
        j = i + 2;
        while (j < source.length && /[0-9a-fA-F_]/.test(source[j])) {
          j++;
        }
      } else {
        while (j < source.length && /[0-9_]/.test(source[j])) {
          j++;
        }
        if (source[j] === '.') {
          j++;
          while (j < source.length && /[0-9_]/.test(source[j])) {
            j++;
          }
        }
        if (/[eE]/.test(source[j] ?? '')) {
          j++;
          if (/[+-]/.test(source[j] ?? '')) {
            j++;
          }
          while (j < source.length && /[0-9_]/.test(source[j])) {
            j++;
          }
        }
      }
      if (source[j] === 'n') {
        j++;
      }
      tokens.push({ type: 'number', value: source.slice(i, j) });
      i = j;
      continue;
    }

    // Identifiers / keywords
    if (IDENTIFIER_START.test(ch)) {
      let j = i;

      while (j < source.length && IDENTIFIER_PART.test(source[j])) {
        j++;
      }

      tokens.push({ type: 'name', value: source.slice(i, j) });
      i = j;
      continue;
    }

    // Punctuators
    let matched = false;

    for (const punct of PUNCTUATORS) {
      if (source.startsWith(punct, i)) {
        tokens.push({ type: 'punct', value: punct });
        i += punct.length;
        matched = true;
        break;
      }
    }

    if (matched) {
      continue;
    }

    tokens.push({ type: 'punct', value: ch });
    i++;
  }

  return tokens;
}

/**
 * Collect the names a token list *declares* (parameters included).
 */
function collectBindings(tokens: Token[]): Set<string> {
  const bound = new Set<string>();
  const bracketStack: string[] = [];

  // var/let/const statement tracking: names directly under an active
  // declaration (before its initializer) bind; anything after `=` is code.
  let declareDepth: number | null = null;
  let inPattern = false;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];

    if (token.type === 'punct') {
      if (token.value === '(' || token.value === '[' || token.value === '{') {
        bracketStack.push(token.value);
      } else if (token.value === ')' || token.value === ']' || token.value === '}') {
        bracketStack.pop();
      }

      const depth = bracketStack.length;

      if (declareDepth !== null) {
        if (token.value === '=' && depth === declareDepth) {
          inPattern = false;
        } else if (token.value === ',' && depth === declareDepth) {
          inPattern = true;
        } else if ((token.value === ';' || token.value === '}') && depth <= (declareDepth ?? 0)) {
          declareDepth = null;
          inPattern = false;
        }
      }

      // Parameter lists: function(x, y), catch (e), (a, b) =>, and method
      // definitions `name(a) {` - a `(` whose group closes before `{`.
      if (token.value === '(') {
        const prev = tokens[i - 1];

        const declared =
          prev !== undefined && (prev.value === 'function' || prev.value === '*' || prev.value === 'catch');

        const methodish =
          prev !== undefined && prev.type === 'name' && !KEYWORDS.has(prev.value) && closesMethodBody(tokens, i);

        const arrowParams = closesArrowFunction(tokens, i);

        if (declared || methodish || arrowParams) {
          i = bindParameterNames(tokens, i, bound);
        }
      }
      continue;
    }

    if (token.type !== 'name') {
      continue;
    }

    const name = token.value;

    if (KEYWORDS.has(name)) {
      if (name === 'var' || name === 'let' || name === 'const') {
        declareDepth = bracketStack.length;
        inPattern = true;
      }

      // `for (const k of items)` / `for (const k in keys)`: what follows the
      // traversal keyword is an expression, not a declaration pattern.
      if ((name === 'of' || name === 'in') && declareDepth !== null) {
        inPattern = false;
      }
      continue;
    }

    const prev = tokens[i - 1];
    const next = tokens[i + 1];

    // Member access: obj.prop / obj?.prop / this.#prop
    if (
      prev !== undefined &&
      prev.type === 'punct' &&
      (prev.value === '.' || prev.value === '?.' || prev.value === '#')
    ) {
      continue;
    }

    // Declared function/class names
    if (prev !== undefined && prev.type === 'name' && (prev.value === 'function' || prev.value === 'class')) {
      bound.add(name);
      continue;
    }

    if (prev !== undefined && prev.type === 'name' && prev.value === '*') {
      const before = tokens[i - 2];
      if (before !== undefined && before.type === 'name' && before.value === 'function') {
        bound.add(name);
        continue;
      }
    }

    // In an active declaration pattern (const a, { x, y }, for (const k of ...))
    if (declareDepth !== null && inPattern && bracketStack.length >= declareDepth) {
      bound.add(name);
      continue;
    }

    // Arrow parameter without parentheses: x => ...
    if (next !== undefined && next.type === 'punct' && next.value === '=>') {
      bound.add(name);
      continue;
    }

    // Property keys / labels: `foo:`. (Ternaries are handled by the same rule,
    // accepting a false negative for `cond ? captured : x` in exchange for
    // never flagging `{ foo: 1 }` literals.)
    if (next !== undefined && next.type === 'punct' && next.value === ':') {
      continue;
    }

    // Method definitions `foo() {}` and calls `foo(...)`: treat as declared.
    // A captured function invoked this way fails at execution instead.
    if (next !== undefined && next.type === 'punct' && next.value === '(') {
      bound.add(name);
      continue;
    }
  }

  return bound;
}

/**
 * Determine whether the `(` at index belongs to a *method definition* - its
 * matching `)` is directly followed by a `{` body. A plain call's parentheses
 * fail this test, so their argument names stay visible as references.
 */
function closesMethodBody(tokens: Token[], open: number): boolean {
  let depth = 0;

  for (let i = open; i < tokens.length; i++) {
    const value = tokens[i].value;

    if (value === '(') {
      depth++;
    } else if (value === ')') {
      depth--;
      if (depth === 0) {
        const next = tokens[i + 1];
        return next !== undefined && next.type === 'punct' && next.value === '{';
      }
    }
  }

  return false;
}

/**
 * Determine whether the `(` at index opens an arrow-function parameter list
 * (its matching `)` is followed by `=>`).
 */
function closesArrowFunction(tokens: Token[], open: number): boolean {
  let depth = 0;

  for (let i = open; i < tokens.length; i++) {
    const value = tokens[i].value;

    if (value === '(') {
      depth++;
    } else if (value === ')') {
      depth--;
      if (depth === 0) {
        const next = tokens[i + 1];
        return next !== undefined && next.type === 'punct' && next.value === '=>' ? true : false;
      }
    }
  }

  return false;
}

/**
 * Bind every identifier inside a parameter list, returning the index of its
 * closing `)` (default values are over-approximated as bindings: never
 * rejects valid code, defers real captures to the child ReferenceError).
 */
function bindParameterNames(tokens: Token[], open: number, bound: Set<string>): number {
  let depth = 0;

  for (let i = open; i < tokens.length; i++) {
    const token = tokens[i];

    if (token.type === 'punct') {
      if (token.value === '(' || token.value === '[' || token.value === '{') {
        depth++;
      } else if (token.value === ')' || token.value === ']' || token.value === '}') {
        depth--;
        if (depth === 0) {
          return i;
        }
      }
      continue;
    }

    if (token.type === 'name' && !KEYWORDS.has(token.value)) {
      bound.add(token.value);
    }
  }

  return tokens.length - 1;
}

/**
 * Collect every identifier the function references from outside its own
 * lexical environment: references (names used as values) that are neither
 * declared within the source nor in `globals`.
 */
export function findFreeVariables(source: string, globals: ReadonlySet<string>): string[] {
  const tokens = tokenize(source);
  const bound = collectBindings(tokens);
  const free = new Set<string>();

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];

    if (token.type !== 'name') {
      continue;
    }

    const name = token.value;

    if (KEYWORDS.has(name) || bound.has(name) || globals.has(name)) {
      continue;
    }

    const prev = tokens[i - 1];
    const next = tokens[i + 1];

    // The member-access / declaration / pattern / key / method shapes already
    // contributed their names to `bound`; everything else is a use.
    if (
      prev !== undefined &&
      prev.type === 'punct' &&
      (prev.value === '.' || prev.value === '?.' || prev.value === '#')
    ) {
      continue;
    }

    // Object keys and labels (`key: value`) are not reads of `key`.
    if (next !== undefined && next.type === 'punct' && next.value === ':') {
      continue;
    }

    free.add(name);
  }

  return [...free];
}
