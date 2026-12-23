/**
 * TemplateCompiler - parses view source into the Ast node tree.
 *
 * Replaces the old regex pipeline with a hand-written scanner + recursive
 * descent parser: echoes, raw blocks, comments, verbatim sections, `<x-...>`
 * component tags and every directive are tokenized in a single pass and
 * assembled into structured nodes, so nesting (@if inside @foreach inside
 * @switch inside a component, nested layouts) is handled by the grammar
 * rather than by repeated regex substitution.
 *
 * Parsing only - no file IO, no data. Compilation happens once per source
 * and the resulting tree is JSON-serializable, which is what lets the
 * CompilerEngine cache it (see ViewCache).
 *
 * Mirrors Illuminate\View\Compilers\BladeCompiler + ComponentTagCompiler
 * (behaviour, not regexes).
 */

import type {
  BlockTest,
  ComponentNode,
  ComponentSlotNode,
  ComponentTagAttribute,
  ComponentTagNode,
  EachNode,
  Node,
  SwitchNode,
  TemplateAst,
} from './Ast';
import { normalizeName } from './ExpressionEvaluator';

/** Raised when a template cannot be parsed. */
export class ViewParseException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ViewParseException';
  }
}

interface Terminator {
  name: string;
  args?: string;
  /** Directive stops omit the kind; tag/slot stops set theirs. */
  kind?: 'directive' | 'tag' | 'slot' | 'slot-close';
  /** Offset the stop was found at, for line-numbered errors. */
  at?: number;
  /** Slot stops carry their parsed name expression / static name. */
  slotName?: string | null;
  slotNameExpr?: string;
  slotAttrs?: ComponentTagAttribute[];
  /** True when the stop came from `@slot(...)` (closed by `@endslot`). */
  viaDirective?: boolean;
}

/** Directives that only make sense as a block closer; stray ones stay text. */
const CLOSE_ONLY = new Set([
  'else',
  'elseif',
  'endif',
  'endunless',
  'endisset',
  'endempty',
  'endfor',
  'endforelse',
  'endforeach',
  'endwhile',
  'endswitch',
  'endcase',
  'endsection',
  'stop',
  'show',
  'append',
  'overwrite',
  'endpush',
  'endpushonce',
  'endprepend',
  'endonce',
  'endcomponent',
  'endslot',
  'endphp',
  'endverbatim',
  'enderror',
  'endauth',
  'endguest',
  'endcan',
  'endcannot',
  'endcanany',
  'endenv',
  'endproduction',
  'endsession',
  'endcontext',
  'endfragment',
  'elseauth',
  'elseguest',
  'elsecan',
  'elsecannot',
  'elsecanany',
]);

/** Characters allowed in a component / slot tag name (Blade's grammar). */
const COMPONENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

interface RawAttribute {
  name: string;
  /** Parenthesized payload for `@class([...])` / `@style([...])`. */
  parens?: string;
  /** `{{ ... }}` pseudo-attribute payload. */
  echo?: string;
  value?: string;
}

interface ComponentTagMatch {
  kind: 'open' | 'close';
  name: string;
  end: number;
  attrs: string;
  selfClosing: boolean;
}

export class TemplateCompiler {
  private source = '';
  private pos = 0;
  private onceCounter = 0;
  private pendingTerminator: Terminator | null = null;
  private lineStarts: number[] = [0];
  private directiveStart = 0;
  /** Names of `<x-...>` tags whose body is currently being parsed. */
  private tagStack: Array<{ name: string; at: number }> = [];
  /** Depth of in-progress `<x-slot>` parses. */
  private slotDepth = 0;

  /** Compile Blade-ish template source into an executable node tree. */
  compile(source: string): TemplateAst {
    this.source = source;
    this.pos = 0;
    this.onceCounter = 0;
    this.pendingTerminator = null;
    this.tagStack = [];
    this.slotDepth = 0;
    this.lineStarts = [0];
    for (let i = 0; i < source.length; i++) {
      if (source[i] === '\n') {
        this.lineStarts.push(i + 1);
      }
    }

    const { nodes, terminator } = this.parseNodes(new Set());
    if (terminator) {
      throw this.parseError(
        `Unexpected @${terminator.name}`,
        terminator.at ?? this.pos,
        'used without a matching opening directive'
      );
    }
    return nodes;
  }

  // -------------------------------------------------------------------------
  // Positions & errors
  // -------------------------------------------------------------------------

  /** 1-based source line containing `offset`. */
  private lineAt(offset: number): number {
    const clamped = Math.max(0, Math.min(offset, this.source.length));
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid] <= clamped) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return lo + 1;
  }

  /** Build a ViewParseException annotated with the offending line. */
  private parseError(prefix: string, at: number, suffix = ''): ViewParseException {
    const line = this.lineAt(at);
    return new ViewParseException(suffix === '' ? `${prefix} on line ${line}` : `${prefix} on line ${line}: ${suffix}`);
  }

  // -------------------------------------------------------------------------
  // Node parsing
  // -------------------------------------------------------------------------

  /** Parse nodes until one of `stops` appears (which is consumed) or EOF. */
  private parseNodes(stops: Set<string>): { nodes: Node[]; terminator: Terminator | null } {
    const nodes: Node[] = [];

    for (;;) {
      const atom = this.parseAtom(stops);
      if (atom === 'eof') {
        return { nodes, terminator: null };
      }
      if (atom === 'stop') {
        const terminator = this.pendingTerminator;
        this.pendingTerminator = null;
        return { nodes, terminator };
      }
      nodes.push(...atom);
    }
  }

  /**
   * Consume the next chunk: a text run, an echo tag, a comment, a component
   * tag or a directive. Returns 'stop' when a stop directive (or a component
   * tag boundary while one is open) was consumed, 'eof' at end of input.
   */
  private parseAtom(stops: Set<string>): Node[] | 'stop' | 'eof' {
    if (this.pos >= this.source.length) {
      return 'eof';
    }

    const start = this.pos;

    for (let i = this.pos; i < this.source.length; i++) {
      const ch = this.source[i];

      if (ch === '\\') {
        // Escaped directive: `\@if(...)` renders as literal text.
        if (this.source[i + 1] === '@') {
          this.pos = i + 2;
          return [{ type: 'text', value: `${this.source.slice(start, i)}@` }];
        }
        continue;
      }

      if (ch === '{') {
        if (this.source.startsWith('{{--', i)) {
          if (i > start) {
            this.pos = i;
            return [{ type: 'text', value: this.source.slice(start, i) }];
          }
          // {{-- comment --}} is dropped entirely.
          const end = this.source.indexOf('--}}', i + 4);
          this.pos = end === -1 ? this.source.length : end + 4;
          return [];
        }
        if (this.source.startsWith('{!!', i)) {
          if (i > start) {
            this.pos = i;
            return [{ type: 'text', value: this.source.slice(start, i) }];
          }
          return this.readRawEcho(i);
        }
        if (this.source.startsWith('{{', i)) {
          if (i > start) {
            this.pos = i;
            return [{ type: 'text', value: this.source.slice(start, i) }];
          }
          return this.readEcho(i);
        }
      }

      if (ch === '<') {
        const tag = this.matchComponentTag(i);
        if (tag) {
          if (i > start) {
            this.pos = i;
            return [{ type: 'text', value: this.source.slice(start, i) }];
          }
          return this.readComponentTag(tag);
        }
      }

      if (ch === '@') {
        // `@@directive` escapes the directive sigil: `@@if` renders as `@if`.
        if (this.source[i + 1] === '@') {
          this.pos = i + 2;
          return [{ type: 'text', value: `${this.source.slice(start, i)}@` }];
        }

        // `@{{ }}` / `@{!! !!}` - escaped echo tags for client-side templating.
        if (this.source.startsWith('@{{', i) || this.source.startsWith('@{!!', i)) {
          const literal = this.source.startsWith('@{{', i) ? '{{' : '{!!';
          if (i > start) {
            this.pos = i;
            return [{ type: 'text', value: this.source.slice(start, i) }];
          }
          this.pos = i + 1 + literal.length;
          return [{ type: 'text', value: literal }];
        }

        const nameMatch = /^@([A-Za-z_][A-Za-z0-9_]*)/.exec(this.source.slice(i));
        if (!nameMatch) {
          continue; // plain '@' (email addresses and the like)
        }
        if (i > start) {
          this.pos = i;
          return [{ type: 'text', value: this.source.slice(start, i) }];
        }
        return this.readDirective(nameMatch[1], i, stops);
      }
    }

    this.pos = this.source.length;
    return [{ type: 'text', value: this.source.slice(start) }];
  }

  /** `{{ expr }}` / `{{{ expr }}}` (legacy triple-brace == raw). */
  private readEcho(i: number): Node[] {
    const triple = this.source.startsWith('{{{', i);
    const openLen = triple ? 3 : 2;
    const closer = triple ? '}}}' : '}}';
    const end = this.findEchoEnd(i + openLen, closer);
    if (end === -1) {
      throw this.parseError('Unclosed {{ expression', i, 'missing closing }}');
    }
    const expr = this.source.slice(i + openLen, end);
    this.pos = end + closer.length;
    return [{ type: 'echo', expr: expr.trim(), escape: !triple }];
  }

  /** `{!! expr !!}`. */
  private readRawEcho(i: number): Node[] {
    const end = this.source.indexOf('!!}', i + 3);
    if (end === -1) {
      throw this.parseError('Unclosed {!! expression', i, 'missing closing !!}');
    }
    const expr = this.source.slice(i + 3, end);
    this.pos = end + 3;
    return [{ type: 'echo', expr: expr.trim(), escape: false }];
  }

  private findEchoEnd(from: number, closer: string): number {
    let i = from;
    while (i < this.source.length) {
      if (this.source.startsWith(closer, i)) {
        return i;
      }
      if (this.source[i] === "'" || this.source[i] === '"' || this.source[i] === '`') {
        const next = skipString(this.source, i);
        i = next === -1 ? this.source.length : next;
        continue;
      }
      i++;
    }
    return -1;
  }

  // -------------------------------------------------------------------------
  // Component tags (<x-name>, <x-slot>, </x-name>)
  // -------------------------------------------------------------------------

  /** Classify the text at `i` as an opening/closing component tag, if any. */
  private matchComponentTag(i: number): ComponentTagMatch | null {
    const rest = this.source.slice(i);

    const close = /^<\s*\/\s*x[-:]([\w\-.:]*)\s*>/.exec(rest);
    if (close) {
      return { kind: 'close', name: close[1], end: i + close[0].length, attrs: '', selfClosing: false };
    }

    const open = /^<\s*x[-:]([A-Za-z0-9][\w\-.:]*)/.exec(rest);
    if (!open) {
      return null;
    }

    const header = this.scanTagHeader(i + open[0].length);
    if (!header) {
      return null; // unterminated tag: leave it to the text scanner
    }
    return { kind: 'open', name: open[1], end: header.end, attrs: header.attrs, selfClosing: header.selfClosing };
  }

  /**
   * Scan the attribute region of an opening tag until the terminating `>`
   * or `/>`, honoring quotes, `{{ }}` echoes and `(...)` / `[...]` groups.
   */
  private scanTagHeader(from: number): { attrs: string; end: number; selfClosing: boolean } | null {
    let i = from;
    let depth = 0;

    while (i < this.source.length) {
      const ch = this.source[i];

      if (ch === '"' || ch === "'" || ch === '`') {
        const next = skipString(this.source, i);
        if (next === -1) {
          return null;
        }
        i = next;
        continue;
      }
      if (ch === '{' && this.source.startsWith('{{', i)) {
        const end = this.source.indexOf('}}', i + 2);
        i = end === -1 ? this.source.length : end + 2;
        continue;
      }
      if (ch === '(' || ch === '[') {
        depth++;
        i++;
        continue;
      }
      if (ch === ')' || ch === ']') {
        depth--;
        i++;
        continue;
      }
      if (ch === '>' && depth === 0) {
        const selfClosing = this.source[i - 1] === '/';
        const attrs = this.source.slice(from, selfClosing ? i - 1 : i);
        return { attrs: attrs.trim(), end: i + 1, selfClosing };
      }
      i++;
    }
    return null;
  }

  /** Handle a classified `<x-...>` match: parse it or report a boundary stop. */
  private readComponentTag(tag: ComponentTagMatch): Node[] | 'stop' {
    const at = this.pos;

    if (tag.kind === 'close') {
      if (tag.name.toLowerCase() === 'slot') {
        if (this.slotDepth > 0) {
          this.pendingTerminator = { name: 'slot', kind: 'slot-close', at };
          this.pos = tag.end;
          return 'stop';
        }
        // Stray `</x-slot>` outside a slot stays literal text, like closers.
        this.pos = tag.end;
        return [{ type: 'text', value: this.source.slice(at, tag.end) }];
      }
      if (this.tagStack.length > 0) {
        this.pendingTerminator = { name: tag.name, kind: 'tag', at };
        this.pos = tag.end;
        return 'stop';
      }
      // Unmatched `</x-foo>` renders as-is, mirroring Blade leaving tags it
      // never opened untouched.
      this.pos = tag.end;
      return [{ type: 'text', value: this.source.slice(at, tag.end) }];
    }

    // `<x-slot ...>` / `<x-slot:name>`: a boundary stop for the component.
    if (/^slot([:-]|$)/i.test(tag.name)) {
      if (this.tagStack.length === 0) {
        // `<x-slot>` outside a component tag: text, like stray closers.
        this.pos = tag.end;
        return [{ type: 'text', value: this.source.slice(at, tag.end) }];
      }
      const shorthand = tag.name.includes(':') ? tag.name.slice(tag.name.indexOf(':') + 1) : '';
      const attrs = this.parseTagAttributes(tag.attrs, at);
      let name: string | null = shorthand ? camelCase(shorthand) : null;
      let nameExpr: string | undefined;
      const remaining: ComponentTagAttribute[] = [];
      for (const attr of attrs) {
        if (!name && nameExpr === undefined && (attr.name === 'name' || attr.name === ':name')) {
          if (attr.mode === 'bound') {
            nameExpr = attr.expr;
          } else if (attr.mode === 'bool') {
            nameExpr = 'true';
          } else {
            name = interpolateValue(attr);
          }
          continue;
        }
        remaining.push(attr);
      }
      this.pendingTerminator = {
        name: 'slot',
        kind: 'slot',
        at,
        slotName: name,
        slotNameExpr: nameExpr,
        slotAttrs: remaining,
      };
      this.pos = tag.end;
      return 'stop';
    }

    this.validateComponentName(tag.name, at);
    const attrs = this.parseTagAttributes(tag.attrs, at);
    const node: ComponentTagNode = {
      type: 'componentTag',
      name: tag.name,
      line: this.lineAt(at),
      attrs,
      slots: [],
      body: [],
    };
    this.pos = tag.end;

    if (tag.selfClosing) {
      return [node];
    }

    this.tagStack.push({ name: tag.name, at });
    try {
      for (;;) {
        const { nodes, terminator } = this.parseNodes(new Set());
        node.body.push(...nodes);

        if (!terminator) {
          throw this.parseError(`Unclosed <x-${tag.name}> component tag`, at, `missing </x-${tag.name}>`);
        }
        if (terminator.kind === 'tag') {
          if (terminator.name !== tag.name) {
            throw this.parseError(
              `Mismatched component tags: </x-${terminator.name}>`,
              terminator.at ?? this.pos,
              `cannot close <x-${tag.name}> opened on line ${this.lineAt(at)}`
            );
          }
          break;
        }
        if (terminator.kind === 'slot') {
          node.slots.push(this.readSlotContent(terminator));
          continue;
        }
        throw this.parseError(
          `Unclosed <x-${tag.name}> component tag`,
          at,
          `@${terminator.name} block crosses the component boundary`
        );
      }
    } finally {
      this.tagStack.pop();
    }

    return [node];
  }

  /** Parse a `<x-slot ...>` stop's contents up to its `</x-slot>`. */
  private readSlotContent(slotStop: Terminator): ComponentSlotNode {
    const openedAt = slotStop.at ?? this.pos;
    const slot: ComponentSlotNode = {
      name: slotStop.slotName ?? null,
      nameExpr: slotStop.slotNameExpr,
      attrs: slotStop.slotAttrs ?? [],
      body: [],
    };

    this.slotDepth++;
    try {
      const slotStops = new Set(slotStop.viaDirective ? ['endslot'] : []);
      for (;;) {
        const { nodes, terminator } = this.parseNodes(slotStops);
        slot.body.push(...nodes);

        if (!terminator) {
          throw this.parseError(
            'Unclosed <x-slot> tag',
            openedAt,
            slotStop.viaDirective ? 'missing @endslot' : 'missing </x-slot>'
          );
        }
        if (terminator.kind === 'slot-close' || (slotStop.viaDirective && terminator.name === 'endslot')) {
          break;
        }
        throw this.parseError(
          'Unclosed <x-slot> tag',
          openedAt,
          terminator.kind === 'tag'
            ? `</x-${terminator.name}> cannot close <x-slot>`
            : `@${terminator.name} crosses the slot boundary`
        );
      }
    } finally {
      this.slotDepth--;
    }

    return slot;
  }

  /** Reject ambiguous / traversal-prone component names at parse time. */
  private validateComponentName(name: string, at: number): void {
    if (!COMPONENT_NAME_RE.test(name) || name.includes('..') || name.endsWith(':') || name.endsWith('.')) {
      throw this.parseError(
        `Invalid component name [${name}]`,
        at,
        'component names must match [A-Za-z0-9._:-] without ".." path segments'
      );
    }
  }

  /**
   * Split an attribute region into Blade-style attributes. Mirrors
   * ComponentTagCompiler::getAttributesFromAttributeString: `:foo="e"` binds,
   * `::foo="v"` escapes to `:foo="v"`, `@foo="h"` is an event attribute,
   * bare names are boolean true, `:$foo` is shorthand, `{{ $attributes }}`
   * spreads the parent bag and `@class([...])` / `@style([...])` compile to
   * class/style list expressions.
   */
  private parseTagAttributes(region: string, at: number): ComponentTagAttribute[] {
    const tokens = this.scanAttributeTokens(region, at);
    const attrs: ComponentTagAttribute[] = [];

    for (const token of tokens) {
      const rawName = token.name;

      if (token.echo !== undefined) {
        const inner = token.echo.trim();
        if (/^\$attributes\b/.test(inner)) {
          attrs.push({ name: 'attributes', mode: 'attributes', expr: inner });
        }
        continue; // other echoes inside a tag header are not attributes in Blade
      }

      if (token.parens !== undefined && /^@(class|style)$/i.test(rawName)) {
        const helper = rawName.slice(1).toLowerCase();
        attrs.push({ name: helper, mode: helper === 'class' ? 'classList' : 'styleList', expr: token.parens });
        continue;
      }

      // `:$foo` short syntax -> :foo="$foo"
      if (rawName.startsWith(':$')) {
        const name = rawName.slice(2);
        if (name.toLowerCase() === 'key') {
          continue; // `key` is reserved by Blade for component identity
        }
        attrs.push({ name, mode: 'bound', expr: normalizeName(name) });
        continue;
      }

      let name = rawName;
      let mode: ComponentTagAttribute['mode'] = 'static';

      if (name.startsWith('::')) {
        name = name.slice(1); // escaped colon
      } else if (name.startsWith(':')) {
        name = name.slice(1);
        mode = 'bound';
      }

      if (name.toLowerCase() === 'key') {
        continue; // `key` is reserved by Blade for component identity
      }

      if (token.value === undefined) {
        attrs.push({ name, mode: 'bool' });
        continue;
      }

      const value = stripAttributeQuotes(token.value);

      if (mode === 'bound') {
        attrs.push({ name, mode, expr: value });
        continue;
      }

      if (name.startsWith('@')) {
        attrs.push({ name, mode: 'static', value }); // event attribute, kept verbatim
        continue;
      }

      const parts = splitAttributeEchoes(value);
      if (parts.length === 1 && parts[0].text !== undefined) {
        attrs.push({ name, mode: 'static', value });
      } else {
        attrs.push({ name, mode: 'interpolate', parts, value });
      }
    }

    return attrs;
  }

  /** Tokenize `a="1" b :c="d" @click="x()" {{ $attributes }}` into parts. */
  private scanAttributeTokens(region: string, at: number): RawAttribute[] {
    const tokens: RawAttribute[] = [];
    let i = 0;

    while (i < region.length) {
      const ch = region[i];
      if (/\s/.test(ch)) {
        i++;
        continue;
      }

      if (region.startsWith('{{', i)) {
        const end = region.indexOf('}}', i + 2);
        if (end === -1) {
          throw this.parseError('Unclosed {{ expression in component tag', at + i, 'missing closing }}');
        }
        tokens.push({ name: '', echo: region.slice(i + 2, end) });
        i = end + 2;
        continue;
      }

      const nameMatch = /^[^\s="'`=<>]+/.exec(region.slice(i));
      if (!nameMatch) {
        i++;
        continue;
      }
      i += nameMatch[0].length;
      const name = nameMatch[0];

      if (region[i] === '(' && /^@(class|style)$/i.test(name)) {
        const end = skipBalanced(region, i);
        if (end === -1) {
          throw this.parseError(`Unclosed arguments for ${name} in component tag`, at + i, 'missing closing )');
        }
        tokens.push({ name, parens: region.slice(i + 1, end) });
        i = end + 1;
        continue;
      }

      if (region[i] === '=') {
        i++;
        const quote = region[i];
        if (quote === '"' || quote === "'") {
          const end = skipString(region, i);
          if (end === -1) {
            throw this.parseError(
              `Unclosed attribute value for [${name}] in component tag`,
              at + i,
              'missing closing quote'
            );
          }
          tokens.push({ name, value: region.slice(i, end) });
          i = end;
        } else {
          const valueMatch = /^[^\s>]*/.exec(region.slice(i)) ?? [''];
          tokens.push({ name, value: valueMatch[0] });
          i += valueMatch[0].length;
        }
        continue;
      }

      tokens.push({ name });
    }

    return tokens;
  }

  // -------------------------------------------------------------------------
  // Directive dispatch
  // -------------------------------------------------------------------------

  private readDirective(name: string, at: number, stops: Set<string>): Node[] | 'stop' {
    const lower = name.toLowerCase();
    const afterName = at + name.length + 1;
    this.directiveStart = at;

    if (stops.has(lower)) {
      // Only argument-taking terminators parse parentheses; `@show(stop)`
      // must not eat the following text as arguments.
      const takesArgs =
        lower === 'elseif' ||
        lower === 'case' ||
        lower === 'slot' ||
        lower === 'elsecan' ||
        lower === 'elsecannot' ||
        lower === 'elsecanany' ||
        lower === 'elseauth' ||
        lower === 'elseguest';
      const args = takesArgs ? this.scanArgs(afterName) : null;
      let end = args ? args.end : afterName;
      if (lower === 'default' && this.source[end] === ':') {
        end++; // @default: form
      }
      this.pendingTerminator =
        lower === 'slot'
          ? { ...this.slotTerminator(args, at), viaDirective: true }
          : { name: lower, args: args?.value, kind: 'directive', at };
      this.pos = end;
      return 'stop';
    }

    if (lower === 'slot' && this.tagStack.length > 0) {
      // `@slot('name') ... @endslot` inside an `<x-...>` body: fold it into
      // the component's slot stops so tag and directive slots behave alike.
      const args = this.scanArgs(afterName);
      if (args) {
        this.pendingTerminator = { ...this.slotTerminator(args, at), viaDirective: true };
        this.pos = args.end;
        return 'stop';
      }
    }

    switch (lower) {
      case 'if':
        return this.readIf(afterName);
      case 'unless':
        return this.readUnless(afterName);
      case 'isset':
        return this.readDefinedCheck(afterName, 'isset');
      case 'empty':
        return this.readDefinedCheck(afterName, 'empty');
      case 'auth':
        return this.readGuardCheck(afterName, false);
      case 'guest':
        return this.readGuardCheck(afterName, true);
      case 'can':
        return this.readGateCheck(afterName, 'can');
      case 'cannot':
        return this.readGateCheck(afterName, 'cannot');
      case 'canany':
        return this.readGateCheck(afterName, 'canany');
      case 'env':
        return this.readEnv(afterName);
      case 'production':
        return this.readProduction(afterName);
      case 'session':
        return this.readSessionOrContext(afterName, 'session');
      case 'context':
        return this.readSessionOrContext(afterName, 'context');
      case 'for':
        return this.readFor(afterName);
      case 'foreach':
        return this.readForeach(afterName);
      case 'while':
        return this.readWhile(afterName);
      case 'switch':
        return this.readSwitch(afterName);
      case 'break':
      case 'continue':
        return this.readControl(afterName, lower);
      case 'extends':
        return this.readExtends(afterName);
      case 'section':
        return this.readSection(afterName);
      case 'yield':
        return this.readYield(afterName);
      case 'parent': {
        const args = this.scanArgs(afterName);
        this.pos = args ? args.end : afterName;
        return [{ type: 'parent' }];
      }
      case 'hassection':
        return this.readSectionCheck(afterName, false);
      case 'sectionmissing':
        return this.readSectionCheck(afterName, true);
      case 'include':
        return this.readInclude(afterName, 'include');
      case 'includeif':
        return this.readInclude(afterName, 'includeIf');
      case 'includewhen':
        return this.readInclude(afterName, 'includeWhen');
      case 'includeunless':
        return this.readInclude(afterName, 'includeUnless');
      case 'includefirst':
        return this.readIncludeFirst(afterName);
      case 'each':
        return this.readEach(afterName);
      case 'push':
        return this.readPush(afterName, 'push');
      case 'pushonce':
        return this.readPush(afterName, 'pushOnce');
      case 'prepend':
        return this.readPush(afterName, 'prepend');
      case 'stack':
        return this.readStack(afterName);
      case 'once':
        return this.readOnce(afterName);
      case 'fragment':
        return this.readFragment(afterName);
      case 'component':
        return this.readComponent(afterName);
      case 'props': {
        const expr = this.requireArgs(afterName, 'props');
        return [{ type: 'props', expr }];
      }
      case 'aware': {
        const expr = this.requireArgs(afterName, 'aware');
        return [{ type: 'aware', expr }];
      }
      case 'use': {
        const args = this.requireArgs(afterName, 'use');
        return [{ type: 'use', entries: parseUseEntries(args) }];
      }
      case 'csrf': {
        this.pos = afterName;
        return [{ type: 'csrf' }];
      }
      case 'method': {
        const expr = this.requireArgs(afterName, 'method');
        return [{ type: 'method', expr }];
      }
      case 'error':
        return this.readError(afterName);
      case 'php':
        return this.readPhp(afterName);
      case 'verbatim':
        return this.readVerbatim(afterName);
      case 'json': {
        const expr = this.requireArgs(afterName, 'json');
        return [{ type: 'json', expr }];
      }
      case 'js': {
        const expr = this.requireArgs(afterName, 'js');
        return [{ type: 'js', expr }];
      }
      case 'class': {
        const expr = this.requireArgs(afterName, 'class');
        return [{ type: 'attrJoin', helper: 'class', expr }];
      }
      case 'style': {
        const expr = this.requireArgs(afterName, 'style');
        return [{ type: 'attrJoin', helper: 'style', expr }];
      }
      case 'checked':
      case 'selected':
      case 'disabled':
      case 'readonly':
      case 'required': {
        const expr = this.requireArgs(afterName, lower);
        return [{ type: 'flag', attribute: lower, expr }];
      }
      case 'lang': {
        const args = this.requireArgs(afterName, 'lang');
        const parts = splitArgs(args);
        return [{ type: 'lang', expr: parts[0] ?? "''", replace: parts[1] }];
      }
      case 'choice': {
        const args = this.requireArgs(afterName, 'choice');
        const parts = splitArgs(args);
        if (parts.length < 2) {
          throw this.parseError('@choice expects @choice(key, number[, replace])', this.directiveStart);
        }
        return [{ type: 'choice', expr: parts[0], number: parts[1], replace: parts[2] }];
      }
      default:
        return this.readCustomDirective(name, afterName, lower);
    }
  }

  /**
   * `@slot('name')` / `<x-slot name="...">` stop metadata. `args` keeps the
   * raw argument text for the old-style @component parser, which evaluates
   * the slot name lazily like the runtime always has.
   */
  private slotTerminator(args: { value: string; end: number } | null, at: number): Terminator {
    const parts = args ? splitArgs(args.value) : [];
    let name: string | null = null;
    let nameExpr: string | undefined;

    const first = (parts[0] ?? '').trim();
    if (/^(['"]).*\1$/.test(first)) {
      name = first.slice(1, -1);
    } else if (first !== '') {
      nameExpr = first;
    }

    return {
      name: 'slot',
      args: args?.value,
      kind: 'slot',
      at,
      slotName: name,
      slotNameExpr: nameExpr,
      slotAttrs: [],
    };
  }

  /**
   * Unknown directives compile to a DirectiveNode; the renderer executes the
   * registered handler (View.directive) or falls back to the original text,
   * exactly like Blade leaving unknown tags untouched. Keeping resolution at
   * render time also makes the compiled cache independent of registration
   * order.
   */
  private readCustomDirective(original: string, afterName: number, lower: string): Node[] {
    if (lower === 'default' && this.source[afterName] === ':') {
      this.pos = afterName + 1;
      return [{ type: 'text', value: this.source.slice(afterName - original.length - 1, this.pos) }];
    }

    // Stray closers (`@endif` without `@if`, `@slot` outside a component,
    // `@show` with no section ...) stay literal text, like Blade.
    const args = this.scanArgs(afterName);
    const end = args ? args.end : afterName;

    if (CLOSE_ONLY.has(lower) || (lower === 'default' && !args)) {
      this.pos = end;
      return [{ type: 'text', value: this.source.slice(afterName - original.length - 1, end) }];
    }

    this.pos = end;
    return [{ type: 'directive', name: original, args: args?.value }];
  }

  /**
   * Blocks (@if / @auth / @can / ...) must close inside their component; a
   * tag boundary stop escaping into a block parser is malformed input.
   */
  private blockTerminator(terminator: Terminator, label: string, openLine: number): void {
    if (terminator.kind && terminator.kind !== 'directive') {
      throw this.parseError(
        `Unclosed @${label} block`,
        terminator.at ?? this.pos,
        `missing its @end directive before a component tag boundary (block opened on line ${openLine})`
      );
    }
  }

  // -- conditional directive blocks -------------------------------------------

  /** Parse an @if-family chain of branches terminated by one of `stops`. */
  private readConditionChain(
    label: string,
    first: BlockTest,
    stops: string[],
    endName: string,
    arm: (name: string, args?: string) => BlockTest | null
  ): Node[] {
    const openAt = this.directiveStart;
    const openLine = this.lineAt(openAt);
    const branches: Array<{ test: BlockTest | null; body: Node[] }> = [{ test: first, body: [] }];
    const stopSet = new Set(stops);

    for (;;) {
      const { nodes, terminator } = this.parseNodes(stopSet);
      branches[branches.length - 1].body = nodes;

      if (!terminator) {
        throw this.parseError(`Unclosed @${label}`, openAt, `missing @${endName}`);
      }
      this.blockTerminator(terminator, label, openLine);
      if (terminator.name.startsWith('end')) {
        break;
      }
      branches.push({ test: terminator.name === 'else' ? null : arm(terminator.name, terminator.args), body: [] });
    }

    return [{ type: 'block', label, branches }];
  }

  private readGuardCheck(afterName: number, guest: boolean): Node[] {
    const args = this.scanArgs(afterName);
    this.pos = args ? args.end : afterName;
    const guard = args && args.value.trim() !== '' ? args.value.trim() : undefined;
    const label = guest ? 'guest' : 'auth';
    return this.readConditionChain(
      label,
      { kind: 'auth', guest, guard },
      ['else', 'elseauth', 'elseguest', 'endif', `end${label}`],
      `end${label}`,
      (name, armArgs) => {
        const armGuard = armArgs && armArgs.trim() !== '' ? armArgs.trim() : undefined;
        return { kind: 'auth', guest: name === 'elseguest', guard: armGuard };
      }
    );
  }

  private readGateCheck(afterName: number, mode: 'can' | 'cannot' | 'canany'): Node[] {
    const args = this.requireArgs(afterName, mode);
    const parts = splitArgs(args);
    if (parts.length < 1 || parts[0] === '') {
      throw this.parseError(`@${mode} requires at least an ability argument`, this.directiveStart);
    }
    const ability = parts[0];
    const extra = parts.slice(1).join(',').trim() || undefined;
    return this.readConditionChain(
      mode,
      { kind: 'can', mode, ability, args: extra },
      ['else', 'elsecan', 'elsecannot', 'elsecanany', 'endif', `end${mode}`],
      `end${mode}`,
      (name, armArgs) => {
        const armParts = armArgs === undefined ? [] : splitArgs(armArgs);
        const armMode = name === 'elsecannot' ? 'cannot' : name === 'elsecanany' ? 'canany' : 'can';
        return {
          kind: 'can',
          mode: armMode,
          ability: armParts[0] ?? "''",
          args: armParts.slice(1).join(',').trim() || undefined,
        };
      }
    );
  }

  private readEnv(afterName: number): Node[] {
    const args = this.requireArgs(afterName, 'env');
    return this.readConditionChain(
      'env',
      { kind: 'env', environments: args },
      ['else', 'endif', 'endenv'],
      'endenv',
      () => null
    );
  }

  private readProduction(afterName: number): Node[] {
    const args = this.scanArgs(afterName);
    this.pos = args ? args.end : afterName;
    return this.readConditionChain(
      'production',
      { kind: 'env', environments: "'production'" },
      ['else', 'endif', 'endproduction', 'endenv'],
      'endproduction',
      () => null
    );
  }

  private readSessionOrContext(afterName: number, kind: 'session' | 'context'): Node[] {
    const args = this.requireArgs(afterName, kind);
    const parts = splitArgs(args);
    return this.readConditionChain(
      kind,
      { kind, key: parts[0], default: parts[1] },
      ['else', 'endif', `end${kind}`],
      `end${kind}`,
      () => null
    );
  }

  // -- control flow -----------------------------------------------------------

  private readIf(afterName: number): Node[] {
    const first = this.requireArgs(afterName, 'if');
    const branches: Array<{ test: string | null; body: Node[] }> = [{ test: first, body: [] }];
    const openAt = this.directiveStart;
    const openLine = this.lineAt(openAt);

    for (;;) {
      const { nodes, terminator } = this.parseNodes(new Set(['else', 'elseif', 'endif']));
      branches[branches.length - 1].body = nodes;

      if (!terminator) {
        throw this.parseError('Unclosed @if', openAt, 'missing @endif');
      }
      this.blockTerminator(terminator, 'if', openLine);
      if (terminator.name === 'endif') {
        break;
      }
      if (terminator.name === 'elseif') {
        if (terminator.args === undefined) {
          throw this.parseError('@elseif requires a condition', terminator.at ?? this.pos);
        }
        branches.push({ test: terminator.args, body: [] });
      } else {
        branches.push({ test: null, body: [] });
      }
    }

    return [{ type: 'if', branches }];
  }

  private readUnless(afterName: number): Node[] {
    const cond = this.requireArgs(afterName, 'unless');
    return this.readBlockAsIf(`!(${cond})`, ['else', 'endunless', 'endif'], 'unless');
  }

  private readDefinedCheck(afterName: number, kind: 'isset' | 'empty'): Node[] {
    const args = this.requireArgs(afterName, kind);
    const test = splitArgs(args)
      .map((arg) => `${kind}(${arg})`)
      .join(' && ');
    return this.readBlockAsIf(test, ['else', `end${kind}`, 'endif'], kind);
  }

  /** Shared @unless / @isset / @empty shape: one test, optional @else, closer. */
  private readBlockAsIf(test: string, stops: string[], label: string): Node[] {
    const openAt = this.directiveStart;
    const openLine = this.lineAt(openAt);
    const branches: Array<{ test: string | null; body: Node[] }> = [{ test, body: [] }];
    const stopSet = new Set(stops);

    for (;;) {
      const { nodes, terminator } = this.parseNodes(stopSet);
      branches[branches.length - 1].body = nodes;
      if (!terminator) {
        throw this.parseError(`Unclosed @${label}`, openAt, `missing @end${label}`);
      }
      this.blockTerminator(terminator, label, openLine);
      if (terminator.name.startsWith('end')) {
        break;
      }
      branches.push({ test: null, body: [] });
    }

    return [{ type: 'if', branches }];
  }

  private readFor(afterName: number): Node[] {
    const args = this.requireArgs(afterName, 'for');
    const parts = splitStatements(args, ';');
    const openAt = this.directiveStart;

    if (parts.length !== 3 && !(parts.length === 2 && args.trim().endsWith(';'))) {
      throw this.parseError('@for expects three semicolon-separated clauses: @for(init; test; update)', openAt);
    }

    const { nodes, terminator } = this.parseNodesUntil('endfor', '@for', openAt);
    this.pos = terminator;
    return [{ type: 'for', init: parts[0] ?? '', test: parts[1] ?? '', update: parts[2] ?? '', body: nodes }];
  }

  private readForeach(afterName: number): Node[] {
    const args = this.requireArgs(afterName, 'foreach');
    const asMatch = splitAs(args);
    if (!asMatch) {
      throw this.parseError('@foreach expects the "collection as $item" syntax', this.directiveStart);
    }

    const { nodes, terminator } = this.parseNodesUntil('endforeach', '@foreach', this.directiveStart);
    this.pos = terminator;
    return [{ type: 'foreach', source: asMatch.source, value: asMatch.value, key: asMatch.key, body: nodes }];
  }

  private readWhile(afterName: number): Node[] {
    const test = this.requireArgs(afterName, 'while');
    const { nodes, terminator } = this.parseNodesUntil('endwhile', '@while', this.directiveStart);
    this.pos = terminator;
    return [{ type: 'while', test, body: nodes }];
  }

  private readSwitch(afterName: number): Node[] {
    const subject = this.requireArgs(afterName, 'switch');
    const openAt = this.directiveStart;
    const cases: SwitchNode['cases'] = [];
    let current: SwitchNode['cases'][number] | null = null;

    for (;;) {
      const { nodes, terminator } = this.parseNodes(new Set(['case', 'default', 'endswitch']));
      if (current) {
        current.body = nodes;
      }

      if (!terminator) {
        throw this.parseError('Unclosed @switch', openAt, 'missing @endswitch');
      }
      if (terminator.kind && terminator.kind !== 'directive') {
        throw this.parseError(
          'Unclosed @switch',
          terminator.at ?? this.pos,
          'missing @endswitch before a component tag boundary'
        );
      }
      if (terminator.name === 'endswitch') {
        break;
      }
      if (terminator.name === 'case') {
        const tests = splitArgs(terminator.args ?? '').filter((t) => t !== '');
        if (tests.length === 0) {
          throw this.parseError('@case requires at least one value', terminator.at ?? this.pos);
        }
        current = { tests, body: [] };
      } else {
        current = { tests: null, body: [] };
      }
      cases.push(current);
    }

    return [{ type: 'switch', expr: subject, cases }];
  }

  private readControl(afterName: number, action: 'break' | 'continue'): Node[] {
    const args = this.scanArgs(afterName);
    this.pos = args ? args.end : afterName;
    const trimmed = args?.value.trim();
    return [{ type: 'control', action, levels: trimmed ? trimmed : undefined }];
  }

  // -- layouts -----------------------------------------------------------------

  private readExtends(afterName: number): Node[] {
    const args = this.requireArgs(afterName, 'extends');
    const parts = splitArgs(args);
    return [{ type: 'extends', view: parts[0], data: parts[1] }];
  }

  private readSection(afterName: number): Node[] {
    const args = this.requireArgs(afterName, 'section');
    const parts = splitArgs(args);
    const name = parts[0];
    const openAt = this.directiveStart;

    if (parts.length > 1) {
      // Inline form: @section('title', 'value')
      return [{ type: 'section', name, inline: parts.slice(1).join(','), body: [], mode: 'stop' }];
    }

    const { nodes, terminator } = this.parseNodes(new Set(['endsection', 'stop', 'show', 'append', 'overwrite']));
    if (!terminator) {
      throw this.parseError('Unclosed @section', openAt, 'missing @endsection');
    }
    if (terminator.kind && terminator.kind !== 'directive') {
      throw this.parseError(
        'Unclosed @section',
        terminator.at ?? this.pos,
        'missing @endsection before a component tag boundary'
      );
    }

    const mode =
      terminator.name === 'endsection' || terminator.name === 'stop'
        ? 'stop'
        : (terminator.name as 'show' | 'append' | 'overwrite');
    return [{ type: 'section', name, body: nodes, mode }];
  }

  private readYield(afterName: number): Node[] {
    const args = this.requireArgs(afterName, 'yield');
    const parts = splitArgs(args);
    return [{ type: 'yield', name: parts[0], default: parts[1] }];
  }

  private readSectionCheck(afterName: number, missing: boolean): Node[] {
    const kind = missing ? 'sectionMissing' : 'hasSection';
    const args = this.requireArgs(afterName, kind);
    const parts = splitArgs(args);
    const name = parts[0];
    const openAt = this.directiveStart;

    const { nodes: body, terminator } = this.parseNodes(new Set(['else', 'endif']));
    if (!terminator) {
      throw this.parseError(`Unclosed @${kind}`, openAt, 'missing @endif');
    }
    if (terminator.kind && terminator.kind !== 'directive') {
      throw this.parseError(
        `Unclosed @${kind}`,
        terminator.at ?? this.pos,
        'missing @endif before a component tag boundary'
      );
    }

    if (terminator.name === 'else') {
      const { nodes: elseBody, terminator: end } = this.parseNodes(new Set(['endif']));
      if (!end) {
        throw this.parseError(`Unclosed @${kind}`, openAt, 'missing @endif');
      }
      return [{ type: 'sectionCheck', name, missing, body, else: elseBody }];
    }

    return [{ type: 'sectionCheck', name, missing, body }];
  }

  // -- includes ------------------------------------------------------------------

  private readInclude(afterName: number, kind: 'include' | 'includeIf' | 'includeWhen' | 'includeUnless'): Node[] {
    const args = this.requireArgs(afterName, kind);
    const parts = splitArgs(args);

    if (kind === 'include' || kind === 'includeIf') {
      return [
        {
          type: 'include',
          view: parts[0],
          data: parts[1],
          mode: kind === 'include' ? 'include' : 'if',
        },
      ];
    }

    if (parts.length < 2) {
      throw this.parseError(`@${kind} requires a condition and a view name`, this.directiveStart);
    }
    return [
      {
        type: 'include',
        view: parts[1],
        data: parts[2],
        mode: kind === 'includeWhen' ? 'when' : 'unless',
        condition: parts[0],
      },
    ];
  }

  private readIncludeFirst(afterName: number): Node[] {
    const args = this.requireArgs(afterName, 'includeFirst');
    const parts = splitArgs(args);
    return [{ type: 'includeFirst', views: parts[0], data: parts[1] }];
  }

  private readEach(afterName: number): Node[] {
    const args = this.requireArgs(afterName, 'each');
    const parts = splitArgs(args);
    if (parts.length < 3) {
      throw this.parseError('@each expects @each(view, data, valueVar[, keyVar[, emptyView]])', this.directiveStart);
    }
    const node: EachNode = {
      type: 'each',
      view: parts[0],
      source: parts[1],
      value: parts[2] ? literalName(parts[2]) : 'item',
    };
    if (parts[3]) {
      node.key = literalName(parts[3]);
    }
    if (parts[4]) {
      node.empty = parts[4];
    }
    return [node];
  }

  // -- stacks / once / fragments / components ---------------------------------------

  private readPush(afterName: number, kind: 'push' | 'pushOnce' | 'prepend'): Node[] {
    const args = this.requireArgs(afterName, kind);
    const parts = splitArgs(args);
    const openAt = this.directiveStart;

    const stops =
      kind === 'pushOnce'
        ? new Set(['endpush', 'endpushonce'])
        : kind === 'prepend'
          ? new Set(['endprepend'])
          : new Set(['endpush']);
    const { nodes, terminator } = this.parseNodes(stops);
    if (!terminator) {
      throw this.parseError(`Unclosed @${kind}`, openAt, `missing @end${kind === 'pushOnce' ? 'push' : kind}`);
    }
    if (terminator.kind && terminator.kind !== 'directive') {
      throw this.parseError(
        `Unclosed @${kind}`,
        terminator.at ?? this.pos,
        `missing @end${kind === 'pushOnce' ? 'push' : kind} before a component tag boundary`
      );
    }

    return [
      {
        type: 'push',
        stack: parts[0],
        body: nodes,
        mode: kind === 'prepend' ? 'prepend' : 'push',
        once: kind === 'pushOnce',
        onceId: parts[1],
      },
    ];
  }

  private readStack(afterName: number): Node[] {
    const args = this.requireArgs(afterName, 'stack');
    const parts = splitArgs(args);
    return [{ type: 'stack', name: parts[0] }];
  }

  private readOnce(afterName: number): Node[] {
    const args = this.scanArgs(afterName);
    this.pos = args ? args.end : afterName;
    const { nodes, terminator } = this.parseNodesUntil('endonce', '@once', this.directiveStart);
    this.pos = terminator;
    return [{ type: 'once', id: String(this.onceCounter++), name: args?.value.trim() || undefined, body: nodes }];
  }

  private readFragment(afterName: number): Node[] {
    const args = this.requireArgs(afterName, 'fragment');
    const parts = splitArgs(args);
    const openAt = this.directiveStart;

    const { nodes, terminator } = this.parseNodes(new Set(['endfragment']));
    if (!terminator) {
      throw this.parseError('Unclosed @fragment', openAt, 'missing @endfragment');
    }

    return [{ type: 'fragment', name: parts[0], data: parts[1], body: nodes }];
  }

  private readComponent(afterName: number): Node[] {
    const args = this.requireArgs(afterName, 'component');
    const parts = splitArgs(args);
    const openAt = this.directiveStart;

    const node: ComponentNode = { type: 'component', view: parts[0], data: parts[1], slots: [], body: [] };
    const body: Node[] = [];

    for (;;) {
      const { nodes, terminator } = this.parseNodes(new Set(['slot', 'endcomponent']));
      body.push(...nodes);

      if (!terminator) {
        throw this.parseError('Unclosed @component', openAt, 'missing @endcomponent');
      }
      if (terminator.kind === 'tag' || terminator.kind === 'slot-close') {
        throw this.parseError(
          'Unclosed @component',
          terminator.at ?? this.pos,
          'missing @endcomponent before a component tag boundary'
        );
      }
      if (terminator.name === 'endcomponent') {
        break;
      }

      // @slot('name') ... @endslot
      const slotName =
        terminator.slotName !== undefined && terminator.slotName !== null
          ? `'${terminator.slotName}'`
          : (terminator.slotNameExpr ?? terminator.args ?? '');
      if (!slotName) {
        throw this.parseError('@slot requires a name', terminator.at ?? this.pos);
      }
      const inner = this.parseNodesUntil('endslot', '@slot', terminator.at ?? this.pos);
      node.slots.push({ name: slotName, body: inner.nodes });
      this.pos = inner.terminator;
    }

    node.body = body;
    return [node];
  }

  // -- forms / utilities ---------------------------------------------------------------

  private readError(afterName: number): Node[] {
    const args = this.requireArgs(afterName, 'error');
    const parts = splitArgs(args);
    const field = parts[0];
    const bag = parts.length > 1 ? parts.slice(1).join(',').trim() : undefined;
    const openAt = this.directiveStart;

    const { nodes: body, terminator } = this.parseNodes(new Set(['else', 'enderror']));
    if (!terminator) {
      throw this.parseError('Unclosed @error', openAt, 'missing @enderror');
    }
    if (terminator.kind && terminator.kind !== 'directive') {
      throw this.parseError(
        'Unclosed @error',
        terminator.at ?? this.pos,
        'missing @enderror before a component tag boundary'
      );
    }

    if (terminator.name === 'else') {
      const { nodes: elseBody, terminator: end } = this.parseNodes(new Set(['enderror']));
      if (!end) {
        throw this.parseError('Unclosed @error', openAt, 'missing @enderror');
      }
      return [{ type: 'error', field, bag, body, else: elseBody }];
    }

    return [{ type: 'error', field, bag, body }];
  }

  private readPhp(afterName: number): Node[] {
    const args = this.scanArgs(afterName);
    if (args) {
      // Inline form: @php($total = $total + 1)
      this.pos = args.end;
      const statements = splitStatements(args.value, ';\n')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      return [{ type: 'php', statements }];
    }

    const openAt = this.directiveStart;
    this.pos = afterName;
    const end = this.source.indexOf('@endphp', this.pos);
    if (end === -1) {
      throw this.parseError('Unclosed @php', openAt, 'missing @endphp');
    }
    const raw = this.source.slice(this.pos, end);
    this.pos = end + '@endphp'.length;

    const statements = splitStatements(raw, ';\n')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    return [{ type: 'php', statements }];
  }

  private readVerbatim(afterName: number): Node[] {
    const openAt = this.directiveStart;
    this.pos = afterName;
    const end = this.source.indexOf('@endverbatim', this.pos);
    if (end === -1) {
      throw this.parseError('Unclosed @verbatim', openAt, 'missing @endverbatim');
    }
    const raw = this.source.slice(this.pos, end);
    this.pos = end + '@endverbatim'.length;
    return [{ type: 'text', value: raw }];
  }

  // -- arg helpers -----------------------------------------------------------------------

  /** Consume `@name(args)` (given the offset just after the name). */
  private requireArgs(afterName: number, name: string): string {
    const scanned = this.scanArgs(afterName);
    if (!scanned) {
      throw this.parseError(`@${name} requires parenthesized arguments`, this.directiveStart);
    }
    this.pos = scanned.end;
    return scanned.value;
  }

  /**
   * If `(` immediately follows the directive name, scan the balanced,
   * string-aware argument text; returns null when there is no adjacency.
   */
  private scanArgs(afterName: number): { value: string; end: number } | null {
    if (this.source[afterName] !== '(') {
      return null;
    }
    const end = skipBalanced(this.source, afterName);
    if (end === -1) {
      throw this.parseError('Unclosed arguments for directive', afterName, 'missing closing )');
    }
    return { value: this.source.slice(afterName + 1, end), end: end + 1 };
  }

  /** Parse a block until `stop`; resolves to the position after the closer. */
  private parseNodesUntil(stop: string, label: string, openAt = this.pos): { nodes: Node[]; terminator: number } {
    const { nodes, terminator } = this.parseNodes(new Set([stop]));
    if (!terminator) {
      throw this.parseError(`Unclosed ${label}`, openAt, `missing @${stop}`);
    }
    if (terminator.kind && terminator.kind !== 'directive') {
      throw this.parseError(
        `Unclosed ${label}`,
        terminator.at ?? this.pos,
        `missing @${stop} before a component tag boundary`
      );
    }
    return { nodes, terminator: this.pos };
  }
}

// ---------------------------------------------------------------------------
// Source scanning helpers (shared, string-aware)
// ---------------------------------------------------------------------------

/** Return the index after the string literal starting at `i`, or -1. */
export function skipString(src: string, i: number): number {
  const quote = src[i];
  let j = i + 1;
  while (j < src.length) {
    if (src[j] === '\\') {
      j += 2;
      continue;
    }
    if (src[j] === quote) {
      return j + 1;
    }
    j++;
  }
  return -1;
}

/** Return the index of the closing bracket matching the opener at `i`, or -1. */
export function skipBalanced(src: string, i: number): number {
  const opener = src[i];
  const closer = opener === '(' ? ')' : opener === '[' ? ']' : opener === '{' ? '}' : '';
  let depth = 0;
  let j = i;

  while (j < src.length) {
    const ch = src[j];
    if (ch === "'" || ch === '"' || ch === '`') {
      const next = skipString(src, j);
      if (next === -1) {
        return -1;
      }
      j = next;
      continue;
    }
    if (ch === opener) {
      depth++;
    } else if (ch === closer) {
      depth--;
      if (depth === 0) {
        return j;
      }
    }
    j++;
  }
  return -1;
}

/** Split top-level (outside strings/brackets) arguments on commas. */
export function splitArgs(src: string): string[] {
  return splitTopLevel(src, ',');
}

/** Split on any of the given separators at nesting depth zero. */
export function splitStatements(src: string, separators: string): string[] {
  return splitTopLevel(src, ...[...separators]);
}

function splitTopLevel(src: string, ...separators: string[]): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let i = 0;

  while (i < src.length) {
    const ch = src[i];

    if (ch === "'" || ch === '"' || ch === '`') {
      const next = skipString(src, i);
      if (next === -1) {
        current += src.slice(i);
        break;
      }
      current += src.slice(i, next);
      i = next;
      continue;
    }

    if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
    }

    if (depth === 0 && separators.includes(ch)) {
      parts.push(current);
      current = '';
      i++;
      continue;
    }

    current += ch;
    i++;
  }

  parts.push(current);
  return parts.map((p) => p.trim());
}

/**
 * Parse `collection as $value` / `collection as $key => $value`, locating the
 * ` as ` separator outside strings and nested brackets.
 */
export function splitAs(args: string): { source: string; value: string; key?: string } | null {
  let depth = 0;
  let i = 0;

  while (i < args.length) {
    const ch = args[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const next = skipString(args, i);
      if (next === -1) {
        return null;
      }
      i = next;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
      i++;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
      i++;
      continue;
    }

    if (depth === 0 && /\s/.test(ch)) {
      const match = /^\s+as\s+/.exec(args.slice(i));
      if (match) {
        const source = args.slice(0, i).trim();
        const tail = args.slice(i + match[0].length).trim();
        if (source && tail) {
          return parseAsTail(source, tail);
        }
      }
    }
    i++;
  }

  return null;
}

/**
 * Resolve @each-style variable name arguments: a quoted string ('item') or
 * a bare/$ variable-style name, mapped to the scope key it should bind.
 */
function literalName(src: string): string {
  const trimmed = src.trim();
  const quoted = /^(['"])(.*)\1$/.exec(trimmed);
  if (quoted) {
    return quoted[2];
  }
  return normalizeName(trimmed);
}

function parseAsTail(source: string, tail: string): { source: string; value: string; key?: string } | null {
  // `$key => $value` form
  const arrow = findTopLevelArrow(tail);
  if (arrow !== -1) {
    const key = tail.slice(0, arrow);
    const value = tail.slice(arrow + 2);
    return { source, key: normalizeName(key), value: normalizeName(value) };
  }

  // Legacy `value, key` form supported by the original engine
  const parts = splitTopLevel(tail, ',');
  if (parts.length === 2 && parts[0] && parts[1]) {
    return { source, value: normalizeName(parts[0]), key: normalizeName(parts[1]) };
  }

  return { source, value: normalizeName(tail) };
}

export function findTopLevelArrow(src: string): number {
  for (let i = 0; i < src.length - 1; i++) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const next = skipString(src, i);
      if (next === -1) {
        return -1;
      }
      i = next - 1;
      continue;
    }
    if (src.startsWith('=>', i)) {
      return i;
    }
  }
  return -1;
}

/** Strip surrounding quotes from a parsed attribute value. */
function stripAttributeQuotes(value: string): string {
  const first = value[0];
  if ((first === '"' || first === "'") && value[value.length - 1] === first && value.length >= 2) {
    return value.slice(1, -1);
  }
  return value;
}

/** Resolve a fully static attribute value to its literal text. */
function interpolateValue(attr: ComponentTagAttribute): string {
  return attr.value ?? attr.parts?.map((part) => part.text ?? '').join('') ?? '';
}

/** `title="Hi {{ $name }}"` -> literal + echo parts. */
function splitAttributeEchoes(value: string): Array<{ text?: string; expr?: string; escape?: boolean }> {
  if (!value.includes('{{') && !value.includes('{!!')) {
    return [{ text: value }];
  }

  const parts: Array<{ text?: string; expr?: string; escape?: boolean }> = [];
  let literal = '';
  let i = 0;

  while (i < value.length) {
    if (value.startsWith('{!!', i)) {
      const end = value.indexOf('!!}', i + 3);
      if (end === -1) {
        literal += value.slice(i);
        break;
      }
      if (literal !== '') {
        parts.push({ text: literal });
        literal = '';
      }
      parts.push({ expr: value.slice(i + 3, end).trim(), escape: false });
      i = end + 3;
      continue;
    }
    if (value.startsWith('{{', i)) {
      const end = value.indexOf('}}', i + 2);
      if (end === -1) {
        literal += value.slice(i);
        break;
      }
      if (literal !== '') {
        parts.push({ text: literal });
        literal = '';
      }
      parts.push({ expr: value.slice(i + 2, end).trim(), escape: true });
      i = end + 2;
      continue;
    }
    literal += value[i++];
  }

  if (literal !== '' || parts.length === 0) {
    parts.push({ text: literal });
  }
  return parts;
}

/** kebab-case / snake_case to camelCase, like Laravel's Str::camel. */
function camelCase(value: string): string {
  return value
    .replace(/[-_.\s]+([a-zA-Z0-9])/g, (_m, chr: string) => chr.toUpperCase())
    .replace(/^([A-Z])/, (m) => m.toLowerCase());
}

/**
 * Normalize `@use` arguments into source/alias entries. Blade accepts
 * `@use('A')`, `@use('A', 'Alias')` and `@use(['A', 'B' => 'Alias'])`.
 */
function parseUseEntries(args: string): Array<{ source: string; alias?: string }> {
  const parts = splitArgs(args);
  if (parts.length === 1 && parts[0].startsWith('[')) {
    const inner = parts[0].slice(1, parts[0].endsWith(']') ? -1 : undefined);
    return splitTopLevel(inner, ',')
      .map((entry) => {
        const arrow = findTopLevelArrow(entry);
        if (arrow === -1) {
          return { source: entry.trim() };
        }
        return { source: entry.slice(0, arrow).trim(), alias: entry.slice(arrow + 2).trim() };
      })
      .filter((entry) => entry.source !== '');
  }

  if (parts.length === 0 || parts[0] === '') {
    return [];
  }
  return [{ source: parts[0], alias: parts[1] }];
}
