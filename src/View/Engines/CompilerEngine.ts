/**
 * CompilerEngine - Blade-compatible view engine.
 *
 * Replaces the old regex TemplateEngine behind the same ViewEngine
 * contract. Pipeline (each concern in its own class per SRP):
 *
 *   TemplateCompiler  source      -> TemplateAst (parsing)
 *   ViewCache         TemplateAst -> disk cache  (source-hash invalidation)
 *   CompilerEngine    TemplateAst -> HTML        (runtime rendering, this file)
 *
 * Sandbox boundary: the engine never calls `eval` or `new Function`. All
 * expressions embedded in templates run through ExpressionEvaluator, a
 * whitelist interpreter over the view data scope (see that file for the
 * supported grammar and the list of global helpers). `@php ... @endphp`
 * therefore supports expression/assignment statements only - not arbitrary
 * JavaScript.
 *
 * Rendering accumulates into caller-owned string buffers so that, like
 * PHP's echo, output produced before a @break/@continue survives the jump.
 *
 * Mirrors Illuminate\View\Engines\CompilerEngine + Illuminate\View\Factory.
 */

import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { ParameterReflector } from '@/Container/ParameterReflector';
import type { BlockTest, ComponentTagAttribute, ComponentTagNode, Node, TemplateAst } from '../Compilers/Ast';
import type { ViewEngine, ViewResolver } from './ViewEngine';
import {
  assignScope,
  childScope,
  createScope,
  evaluate,
  ExpressionError,
  looseEqual,
  normalizeName,
  stringifyValue,
  toEntries,
  toIterable,
  UndefinedVariableError,
  type Scope,
} from '../Compilers/ExpressionEvaluator';
import { TemplateCompiler, splitArgs } from '../Compilers/TemplateCompiler';
import { ViewCache } from '../Compilers/ViewCache';
import {
  Component,
  type ComponentConstructor,
  type ComponentContainer,
  type ComponentRenderResult,
  type ComponentViewFactory,
} from '../Component';
import { camelKey, ComponentAttributeBag, isHtmlable } from '../ComponentAttributeBag';
import { ComponentResolver, type ComponentDefinition, type ComponentViewFinder } from '../ComponentResolver';
import { DYNAMIC_COMPONENT_TAG, InvalidComponentNameError, sanitizeComponentName } from '../DynamicComponent';

/**
 * Sentinel written where a section body used `@parent`; a later (ancestor)
 * section definition of the same name replaces it with that definition's
 * content, exactly like Blade's parent placeholders. Unresolved sentinels
 * are stripped from the final output.
 */
const PARENT_MARKER = '\u0000orchestr:parent\u0000';

/** Extra context passed to a custom directive handler. */
export interface DirectiveContext {
  /** Evaluate an expression in the current view scope (sandboxed). */
  evaluate(expr: string): unknown;
  /** HTML-escape a value the way `{{ }}` would. */
  escape(value: unknown): string;
  /** The current view data as a plain object. */
  data: Record<string, unknown>;
}

/** Handler registered through `View.directive(name, handler)`. */
export type CustomDirectiveHandler = (args: string, ctx: DirectiveContext) => string | Promise<string>;

/** A component tag attribute resolved to `[name, value, wasBound]`. */
type TagEntry = [string, unknown, boolean];

/** Translator used by `@lang` / `@choice`; falls back to the key. */
export type ViewTranslator = (
  key: string,
  number?: number,
  replace?: Record<string, unknown>
) => string | null | undefined;

/** Answers `@auth` / `@guest`: is a user present on the guard? */
export type AuthConditionResolver = (guard?: string) => boolean | Promise<boolean>;

/**
 * Answers `@can` / `@cannot` / `@canany`. `abilities` is a single ability
 * for can/cannot and the full list for canany; `args` holds the evaluated
 * extra arguments from the directive.
 */
export type GateConditionResolver = (
  mode: 'can' | 'cannot' | 'canany',
  abilities: string[],
  args: unknown[]
) => boolean | Promise<boolean>;

/** Answers `@env(...)` / `@production`. */
export type EnvironmentConditionResolver = (environments: string[]) => boolean | Promise<boolean>;

/** Minimal session view used by `@session(...)`. */
export interface ViewSessionStore {
  has(key: string): boolean;
  get(key: string, fallback?: unknown): unknown;
}

export type SessionResolver = () => ViewSessionStore | Record<string, unknown> | null | undefined;

/** Answers `@context('key')`. */
export type ContextResolver = (key: string, fallback?: unknown) => unknown;

/** `$loop` metadata exposed inside @foreach / @each bodies. */
interface LoopInfo {
  iteration: number;
  index: number;
  remaining: number;
  count: number;
  first: boolean;
  last: boolean;
  depth: number;
  parent: LoopInfo | null;
}

class BreakSignal {
  constructor(public levels = 1) {}
}

class ContinueSignal {
  constructor(public levels = 1) {}
}

/** Per-render shared state: sections, stacks and once-block bookkeeping. */
interface RenderCtx {
  sections: Map<string, string>;
  stacks: Map<string, string[]>;
  onceKeys: Set<string>;
  /** Captured `@fragment` contents, in definition order. */
  fragments: Map<string, string>;
  /**
   * Data of the components currently rendering, outermost first. `@aware`
   * reads through this stack like Factory::getConsumableComponentData.
   */
  componentFrames: Array<Record<string, unknown>>;
}

/** Per-file execution frame collecting @extends footers. */
interface Frame {
  ctx: RenderCtx;
  path: string;
  extends: Array<{ view: string; data?: string }>;
}

/** Accumulated node output; ownership by loops keeps partial echo alive. */
export type OutputBuffer = string[];

/**
 * A string of pre-rendered HTML. Echoing one with `{{ }}` is NOT escaped,
 * mirroring Blade's treatment of Htmlable instances (component slots and
 * application-provided markup).
 */
export class HtmlString {
  constructor(public readonly html: string = '') {}

  toHtml(): string {
    return this.html;
  }

  toString(): string {
    return this.html;
  }
}

export interface CompilerEngineOptions {
  /** Disk cache for compiled ASTs; omit for in-memory compilation only. */
  cache?: ViewCache | null;
}

export class CompilerEngine implements ViewEngine {
  protected compiler = new TemplateCompiler();
  protected resolver: ViewResolver | null = null;
  protected cache: ViewCache | null;
  protected memoryCache = new Map<string, { hash: string; ast: TemplateAst; deps: Record<string, string> }>();
  protected inlineCache = new Map<string, { key: string; ast: TemplateAst }>();
  protected directives = new Map<string, CustomDirectiveHandler>();
  protected csrfTokenResolver: (() => string) | null = null;
  protected translator: ViewTranslator | null = null;
  protected components = new ComponentResolver();
  protected container: ComponentContainer | null = null;
  protected authResolver: AuthConditionResolver | null = null;
  protected gateResolver: GateConditionResolver | null = null;
  protected environmentResolver: EnvironmentConditionResolver | null = null;
  protected sessionResolver: SessionResolver | null = null;
  protected contextResolver: ContextResolver | null = null;
  protected viewUses = new Map<string, unknown>();
  /** Bumped whenever registration state mutates; seeds the cache signature. */
  protected registryVersion = 0;
  private cachedSignature: string | null = null;

  constructor(options: CompilerEngineOptions = {}) {
    this.cache = options.cache ?? null;
  }

  // -------------------------------------------------------------------------
  // Configuration
  // -------------------------------------------------------------------------

  /** Set the resolver used by @include / @extends / @each / @component. */
  setResolver(resolver: ViewResolver): void {
    this.resolver = resolver;
  }

  /** Attach (or detach) the on-disk compiled-view cache. */
  setCache(cache: ViewCache | null): void {
    this.cache = cache;
  }

  getCache(): ViewCache | null {
    return this.cache;
  }

  /** Register a custom directive handler; name is matched case-insensitively. */
  registerDirective(name: string, handler: CustomDirectiveHandler): void {
    this.directives.set(name.toLowerCase(), handler);
    this.registryVersion++;
    this.cachedSignature = null;
  }

  /** Determine whether a custom directive has been registered. */
  hasDirective(name: string): boolean {
    return this.directives.has(name.toLowerCase());
  }

  /** Registered custom directive names (for introspection/tests). */
  listDirectives(): string[] {
    return [...this.directives.keys()];
  }

  /** Remove a custom directive registration. */
  forgetDirective(name: string): void {
    this.directives.delete(name.toLowerCase());
    this.registryVersion++;
    this.cachedSignature = null;
  }

  /** Supply the CSRF token for @csrf when it is not in the view data. */
  setCsrfTokenResolver(resolver: (() => string) | null): void {
    this.csrfTokenResolver = resolver;
  }

  /** Supply translations for @lang / @choice. */
  setTranslator(translator: ViewTranslator | null): void {
    this.translator = translator;
  }

  /** Attach the service container used to build class components and @use. */
  setContainer(container: ComponentContainer | null): void {
    this.container = container;
  }

  /** Supply the authentication check for @auth / @guest. */
  setAuthResolver(resolver: AuthConditionResolver | null): void {
    this.authResolver = resolver;
  }

  /** Supply the authorization check for @can / @cannot / @canany. */
  setGateResolver(resolver: GateConditionResolver | null): void {
    this.gateResolver = resolver;
  }

  /** Supply the application environment for @env / @production. */
  setEnvironmentResolver(resolver: EnvironmentConditionResolver | null): void {
    this.environmentResolver = resolver;
  }

  /** Supply the active session store for @session blocks. */
  setSessionResolver(resolver: SessionResolver | null): void {
    this.sessionResolver = resolver;
  }

  /** Supply the log context repository for @context blocks. */
  setContextResolver(resolver: ContextResolver | null): void {
    this.contextResolver = resolver;
  }

  // -------------------------------------------------------------------------
  // Component registration (Laravel: Blade::component / componentNamespace)
  // -------------------------------------------------------------------------

  /**
   * Register a component alias. `target` may be a Component subclass, an
   * instance, a factory function, a view name or inline markup (Laravel's
   * inline components).
   */
  registerComponent(alias: string, target: unknown): void {
    this.components.register(alias, target);
    this.registryVersion++;
    this.cachedSignature = null;
  }

  /** Register many aliases at once. */
  registerComponents(components: Record<string, unknown> | Array<[string, unknown]>): void {
    this.components.registerMany(components);
    this.registryVersion++;
    this.cachedSignature = null;
  }

  /** Forget a component alias. */
  forgetComponent(alias: string): void {
    this.components.forget(alias);
    this.registryVersion++;
    this.cachedSignature = null;
  }

  /** Map `<x-prefix::name>` to a directory containing component views. */
  registerComponentNamespace(prefix: string, directory: string): void {
    this.components.registerNamespace(prefix, directory);
    this.registryVersion++;
    this.cachedSignature = null;
  }

  /** Add an extra anonymous component directory (optionally prefixed). */
  registerAnonymousComponentPath(directory: string, prefix: string | null = null): void {
    this.components.registerAnonymousPath(directory, prefix);
    this.registryVersion++;
    this.cachedSignature = null;
  }

  /** Registered component aliases (introspection / tests). */
  listComponents(): string[] {
    return this.components.listAliases();
  }

  /** Bind a value/classes for `@use` in views. */
  registerViewUse(source: string, value: unknown): void {
    this.viewUses.set(source, value);
    this.registryVersion++;
    this.cachedSignature = null;
  }

  // -------------------------------------------------------------------------
  // Entry points
  // -------------------------------------------------------------------------

  /**
   * Get the evaluated contents of the view.
   * Implements the ViewEngine contract.
   */
  async get(path: string, data: Record<string, any>): Promise<string> {
    return (await this.getWithFragments(path, data)).html;
  }

  /**
   * Render a view and also return every `@fragment` content captured during
   * the render, backing View::fragment / View::fragments.
   */
  async getWithFragments(
    path: string,
    data: Record<string, any>
  ): Promise<{ html: string; fragments: Record<string, string> }> {
    const ctx = this.newCtx();
    const output = await this.renderFile(path, createScope(data), ctx);
    return { html: this.stripParentMarkers(output), fragments: Object.fromEntries(ctx.fragments) };
  }

  /**
   * Render a template source string with the given data - handy for tests,
   * mail bodies, and parity checks against the old engine.
   */
  async renderString(source: string, data: Record<string, any> = {}): Promise<string> {
    const ast = this.compiler.compile(source);
    const ctx = this.newCtx();
    const frame: Frame = { ctx, path: '<string>', extends: [] };
    const buf: OutputBuffer = [];
    await this.executeNodes(ast, createScope(data), frame, buf);
    return this.stripParentMarkers(buf.join(''));
  }

  /** Parse (and cache) the file's AST without rendering - used by view:cache. */
  compileFile(path: string): TemplateAst {
    return this.loadAst(path);
  }

  /** Drop in-memory and on-disk compiled views; returns files deleted. */
  flushCompiled(): number {
    this.memoryCache.clear();
    this.inlineCache.clear();
    return this.cache ? this.cache.flush() : 0;
  }

  // -------------------------------------------------------------------------
  // Loading & caching
  // -------------------------------------------------------------------------

  protected newCtx(): RenderCtx {
    return { sections: new Map(), stacks: new Map(), onceKeys: new Set(), fragments: new Map(), componentFrames: [] };
  }

  /**
   * Load the compiled AST for a file, revalidating the view source, every
   * referenced component/include file and the directive/component
   * registrations, so touching a shared file invalidates dependent caches.
   */
  protected loadAst(path: string): TemplateAst {
    const source = readFileSync(path, 'utf8');
    const hash = createHash('sha256').update(source).digest('hex');

    const memory = this.memoryCache.get(path);
    if (memory && memory.hash === hash && this.dependenciesFresh(memory.ast, memory.deps)) {
      return memory.ast;
    }

    const disk = this.cache?.get(path, source, (ast) => this.dependenciesFor(ast)) ?? null;
    if (disk) {
      this.memoryCache.set(path, { hash, ast: disk, deps: this.dependenciesFor(disk) });
      return disk;
    }

    const ast = this.compiler.compile(source);
    this.memoryCache.set(path, { hash, ast, deps: this.dependenciesFor(ast) });
    this.cache?.put(path, source, ast, this.dependenciesFor(ast));
    return ast;
  }

  /** Recompute dependency hashes and compare them against a cached map. */
  protected dependenciesFresh(ast: TemplateAst, deps: Record<string, string>): boolean {
    const current = this.dependenciesFor(ast);
    const keys = Object.keys(deps);
    const currentKeys = Object.keys(current);
    if (keys.length !== currentKeys.length) {
      return false;
    }
    return keys.every((key) => current[key] === deps[key]);
  }

  /**
   * Collect the content hashes of every file and registration the compiled
   * tree depends on: literal @include/@extends/@each/@component targets,
   * resolvable anonymous component files, and the combined signature of
   * custom directives, aliases and inline components.
   */
  protected dependenciesFor(ast: Node[]): Record<string, string> {
    const deps: Record<string, string> = {};

    const addView = (name: unknown): void => {
      if (typeof name !== 'string' || name === '') {
        return;
      }
      const path = this.tryResolvePath(name);
      if (path) {
        deps[`file:${path}`] = this.hashFile(path);
      }
    };

    const walk = (nodes: Node[]): void => {
      for (const node of nodes) {
        switch (node.type) {
          case 'extends':
            addView(literalString(node.view));
            break;
          case 'include':
            addView(literalString(node.view));
            break;
          case 'each':
            addView(literalString(node.view));
            if (node.empty && !literalString(node.empty)?.startsWith('raw|')) {
              addView(literalString(node.empty));
            }
            break;
          case 'component':
            addView(literalString(node.view));
            walk(node.slots.flatMap((slot) => slot.body));
            break;
          case 'componentTag': {
            const def = this.resolveComponentDefinition(node.name);
            if (def?.kind === 'view') {
              const path = this.componentFilePath(def);
              if (path) {
                deps[`file:${path}`] = this.hashFile(path);
              }
            }
            walk(node.body);
            for (const slot of node.slots) {
              walk(slot.body);
            }
            break;
          }
          case 'if':
            node.branches.forEach((b) => walk(b.body));
            break;
          case 'block':
            node.branches.forEach((b) => walk(b.body));
            break;
          case 'foreach':
          case 'for':
          case 'while':
          case 'once':
          case 'push':
          case 'fragment':
          case 'error':
            walk(node.body);
            break;
          case 'section':
            walk(node.body);
            break;
          case 'sectionCheck':
            walk(node.body);
            if (node.else) {
              walk(node.else);
            }
            break;
          case 'switch':
            node.cases.forEach((c) => walk(c.body));
            break;
          case 'directive':
            break; // covered by the registry signature below
          default:
            break;
        }
      }
    };

    walk(ast);
    deps['@registry'] = this.registrySignature();
    return deps;
  }

  /** Hash over custom directives, component registrations and @use bindings. */
  protected registrySignature(): string {
    if (this.cachedSignature) {
      return this.cachedSignature;
    }
    const parts: string[] = [];
    for (const name of [...this.directives.keys()].sort()) {
      parts.push(`d:${name}:${this.directives.get(name)?.toString() ?? ''}`);
    }
    parts.push(`c:${this.components.signature()}`);
    for (const name of [...this.viewUses.keys()].sort()) {
      parts.push(`u:${name}`);
    }
    return (this.cachedSignature = createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 32));
  }

  protected hashFile(path: string): string {
    try {
      return createHash('sha256').update(readFileSync(path, 'utf8')).digest('hex');
    } catch {
      return 'missing';
    }
  }

  /** Compile (cached) + render a file, then flush its @extends footers. */
  protected async renderFile(path: string, scope: Scope, ctx: RenderCtx): Promise<string> {
    const ast = this.loadAst(path);
    const frame: Frame = { ctx, path, extends: [] };
    const buf: OutputBuffer = [];
    try {
      await this.executeNodes(ast, scope, frame, buf);
    } catch (err) {
      // A break/continue that escapes its file terminates that file's render
      // with the output accumulated so far, like a PHP break at scope.
      if (!(err instanceof BreakSignal) && !(err instanceof ContinueSignal)) {
        throw err;
      }
    }

    let out = buf.join('');

    // Blade appends parent templates as a footer: they render after the
    // whole child file (and therefore see every captured section).
    for (const parent of frame.extends) {
      const layoutName = stringifyValue(this.evaluateExpr(parent.view, scope, ''));
      const extra = parent.data ? this.toObject(this.evaluateExpr(parent.data, scope, {})) : {};
      const layoutScope = childScope(createScope(this.flattenScope(scope)), extra);
      out += await this.renderFile(this.resolvePath(layoutName), layoutScope, ctx);
    }

    return out;
  }

  protected resolvePath(name: string): string {
    if (!this.resolver) {
      throw new Error(
        `CompilerEngine: No resolver set. Cannot resolve view "${name}". ` +
          `Call setResolver() before using @include, @extends, @each or @component.`
      );
    }
    return this.resolver.findView(name);
  }

  protected tryResolvePath(name: string): string | null {
    try {
      return this.resolvePath(name);
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Node execution
  // -------------------------------------------------------------------------

  protected async executeNodes(nodes: Node[], scope: Scope, frame: Frame, buf: OutputBuffer): Promise<void> {
    for (const node of nodes) {
      await this.executeNode(node, scope, frame, buf);
    }
  }

  /** Render `nodes` into a private buffer and return its text. */
  protected async capture(nodes: Node[], scope: Scope, frame: Frame): Promise<string> {
    const buf: OutputBuffer = [];
    await this.executeNodes(nodes, scope, frame, buf);
    return buf.join('');
  }

  protected async executeNode(node: Node, scope: Scope, frame: Frame, buf: OutputBuffer): Promise<void> {
    switch (node.type) {
      case 'text':
        buf.push(node.value);
        return;

      case 'echo': {
        let value: unknown;
        try {
          value = evaluate(node.expr, scope);
        } catch (err) {
          if (err instanceof UndefinedVariableError || err instanceof ExpressionError) {
            value = '';
          } else {
            throw err;
          }
        }
        if (value instanceof HtmlString) {
          buf.push(value.html);
          return;
        }
        if (isHtmlable(value)) {
          buf.push(value.toHtml());
          return;
        }
        const text = stringifyValue(value);
        buf.push(node.escape ? this.escapeHtml(text) : text);
        return;
      }

      case 'if': {
        for (const branch of node.branches) {
          if (branch.test === null || this.checkCondition(branch.test, scope)) {
            await this.executeNodes(branch.body, scope, frame, buf);
            return;
          }
        }
        return;
      }

      case 'foreach':
        await this.runForeach(node, scope, frame, buf);
        return;

      case 'for':
        await this.runFor(node, scope, frame, buf);
        return;

      case 'while':
        await this.runWhile(node, scope, frame, buf);
        return;

      case 'switch':
        await this.runSwitch(node, scope, frame, buf);
        return;

      case 'control': {
        const levels = this.resolveLevels(node.levels, scope);
        if (levels === 0) {
          return;
        }
        throw node.action === 'break' ? new BreakSignal(levels) : new ContinueSignal(levels);
      }

      case 'extends': {
        frame.extends.push({ view: node.view, data: node.data });
        return;
      }

      case 'section': {
        const name = stringifyValue(this.evaluateExpr(node.name, scope, ''));
        let content: string;
        if (node.inline !== undefined) {
          content = this.escapeHtml(stringifyValue(this.evaluateExpr(node.inline, scope, '')));
        } else {
          // Section bodies capture into their own buffer but share the outer
          // one's partial state via capture(): breaks inside sections behave
          // like PHP's ob_* nesting.
          content = await this.captureSection(node, scope, frame);
        }
        this.storeSection(frame.ctx, name, content, node.mode);
        if (node.mode === 'show') {
          buf.push(this.yieldSection(frame.ctx, name));
        }
        return;
      }

      case 'yield': {
        const name = stringifyValue(this.evaluateExpr(node.name, scope, ''));
        const fallback =
          node.default !== undefined ? this.escapeHtml(stringifyValue(this.evaluateExpr(node.default, scope, ''))) : '';
        buf.push(this.yieldSection(frame.ctx, name, fallback));
        return;
      }

      case 'parent':
        buf.push(PARENT_MARKER);
        return;

      case 'sectionCheck': {
        const name = stringifyValue(this.evaluateExpr(node.name, scope, ''));
        // Blade branches on the *content*: @hasSection('x') is false when the
        // section is missing or renders to whitespace only.
        const exists = this.yieldSection(frame.ctx, name).trim() !== '';
        const body = exists !== node.missing ? node.body : (node.else ?? []);
        await this.executeNodes(body, scope, frame, buf);
        return;
      }

      case 'include':
        await this.runInclude(node, scope, frame, buf);
        return;

      case 'includeFirst':
        await this.runIncludeFirst(node, scope, frame, buf);
        return;

      case 'each':
        await this.runEach(node, scope, frame, buf);
        return;

      case 'push': {
        const stack = stringifyValue(this.evaluateExpr(node.stack, scope, ''));
        if (node.once) {
          const onceId = node.onceId !== undefined ? stringifyValue(this.evaluateExpr(node.onceId, scope, '')) : '';
          const key = `pushOnce:${stack}:${onceId}:${frame.path}`;
          if (frame.ctx.onceKeys.has(key)) {
            return;
          }
          frame.ctx.onceKeys.add(key);
        }
        const content = await this.capture(node.body, scope, frame);
        const entries = frame.ctx.stacks.get(stack) ?? [];
        if (node.mode === 'prepend') {
          entries.unshift(content);
        } else {
          entries.push(content);
        }
        frame.ctx.stacks.set(stack, entries);
        return;
      }

      case 'stack': {
        const stack = stringifyValue(this.evaluateExpr(node.name, scope, ''));
        buf.push((frame.ctx.stacks.get(stack) ?? []).join('\n'));
        return;
      }

      case 'once': {
        // @once('key') dedupes on the explicit id; the bare form gets a
        // per-template occurrence id assigned at compile time.
        const name = node.name ? stringifyValue(this.evaluateExpr(node.name, scope, '')) : '';
        const key = `once:${name === '' ? `${frame.path}#${node.id}` : name}`;
        if (frame.ctx.onceKeys.has(key)) {
          return;
        }
        frame.ctx.onceKeys.add(key);
        await this.executeNodes(node.body, scope, frame, buf);
        return;
      }

      case 'component':
        await this.runComponent(node, scope, frame, buf);
        return;

      case 'componentTag':
        await this.runComponentTag(node, scope, frame, buf);
        return;

      case 'block':
        await this.runBlock(node, scope, frame, buf);
        return;

      case 'fragment': {
        const name = stringifyValue(this.evaluateExpr(node.name, scope, ''));
        const extra = node.data ? this.toObject(this.evaluateExpr(node.data, scope, {})) : {};
        const content = await this.capture(node.body, childScope(scope, extra), frame);
        frame.ctx.fragments.set(name, content);
        buf.push(content);
        return;
      }

      case 'use': {
        for (const entry of node.entries) {
          const source = stringifyValue(this.evaluateExpr(entry.source, scope, ''));
          if (source === '') {
            continue;
          }
          const alias = entry.alias
            ? normalizeName(stringifyValue(this.evaluateExpr(entry.alias, scope, '')))
            : shortName(source);
          const value = this.resolveViewUse(source, scope);
          if (value !== undefined) {
            scope[alias] = value;
          }
        }
        return;
      }

      case 'aware': {
        const entries = toEntries(this.evaluateExpr(node.expr, scope, []));
        for (const [key, fallback] of entries) {
          const name = typeof key === 'number' ? normalizeName(stringifyValue(fallback)) : String(key);
          const def = typeof key === 'number' ? undefined : fallback;
          scope[name] = this.getConsumableComponentData(frame.ctx, name, def);
        }
        return;
      }

      case 'props': {
        const value = this.evaluateExpr(node.expr, scope, []);
        const entries = toEntries(value);
        const bag = scope.attributes instanceof ComponentAttributeBag ? scope.attributes : null;

        for (const [key, def] of entries) {
          const name = typeof key === 'number' ? normalizeName(stringifyValue(def)) : String(key);
          if (bag) {
            const fromAttr = bag.get(name) ?? bag.get(kebabKey(name));
            if (fromAttr !== undefined && !(name in scope)) {
              scope[name] = fromAttr;
            }
          }
          if (!(name in scope)) {
            assignScope(scope, name, def);
          }
        }

        // Prop names leave the attributes bag (Blade's compileProps), so the
        // rest of the component tag's attributes flow into `$attributes`.
        if (bag) {
          scope.attributes = bag.except(
            ComponentAttributeBag.extractPropNames(entries.map(([k, v]) => (typeof k === 'number' ? String(v) : k)))
          );
        }
        return;
      }

      case 'csrf': {
        const token = this.resolveCsrfToken(scope);
        buf.push(`<input type="hidden" name="_token" value="${this.escapeHtml(token)}" autocomplete="off">`);
        return;
      }

      case 'method': {
        const verb = stringifyValue(this.evaluateExpr(node.expr, scope, ''));
        buf.push(`<input type="hidden" name="_method" value="${this.escapeHtml(verb)}">`);
        return;
      }

      case 'error': {
        const field = stringifyValue(this.evaluateExpr(node.field, scope, ''));
        const bag = node.bag === undefined ? undefined : stringifyValue(this.evaluateExpr(node.bag, scope, ''));
        const message = this.firstErrorMessage(scope, field, bag);
        if (message !== null) {
          await this.executeNodes(node.body, childScope(scope, { message, first: message }), frame, buf);
          return;
        }
        await this.executeNodes(node.else ?? [], scope, frame, buf);
        return;
      }

      case 'php': {
        for (const statement of node.statements) {
          evaluate(statement, scope);
        }
        return;
      }

      case 'json': {
        buf.push(this.jsonEncodeHtmlSafe(this.normalizeJson(this.evaluateExpr(node.expr, scope, null))));
        return;
      }

      case 'js': {
        // Blade's @js renders Illuminate\Support\Js::from(...): JSON escaped
        // for safe embedding inside <script> tags and HTML attributes.
        buf.push(this.jsonEncodeHtmlSafe(this.normalizeJson(this.evaluateExpr(node.expr, scope, null))));
        return;
      }

      case 'attrJoin': {
        const value = this.evaluateExpr(node.expr, scope, '');
        buf.push(node.helper === 'class' ? this.buildClassList(value) : this.buildStyleString(value));
        return;
      }

      case 'flag': {
        const value = this.evaluateExpr(node.expr, scope, false);
        if (value) {
          buf.push(node.attribute);
        }
        return;
      }

      case 'lang': {
        const key = stringifyValue(this.evaluateExpr(node.expr, scope, ''));
        const replace = node.replace ? this.toObject(this.evaluateExpr(node.replace, scope, {})) : undefined;
        buf.push(this.translate(key, undefined, replace) ?? key);
        return;
      }

      case 'choice': {
        const key = stringifyValue(this.evaluateExpr(node.expr, scope, ''));
        const number = Number(this.evaluateExpr(node.number, scope, 1)) || 0;
        const replace = node.replace ? this.toObject(this.evaluateExpr(node.replace, scope, {})) : undefined;
        buf.push(this.translate(key, number, replace) ?? key);
        return;
      }

      case 'directive': {
        buf.push(await this.runCustomDirective(node, scope));
        return;
      }

      default:
        return;
    }
  }

  /**
   * Section capture shares the surrounding buffer chain so partial output
   * before a signal is not silently thrown away by ob-equivalent capture.
   */
  private async captureSection(node: Extract<Node, { type: 'section' }>, scope: Scope, frame: Frame): Promise<string> {
    const buf: OutputBuffer = [];
    try {
      await this.executeNodes(node.body, scope, frame, buf);
    } catch (err) {
      if (!(err instanceof BreakSignal) && !(err instanceof ContinueSignal)) {
        throw err;
      }
      // The signal keeps travelling outward after the section is stored.
      const content = buf.join('');
      this.storeSection(
        frame.ctx,
        stringifyValue(this.evaluateExpr(node.name, scope, '')),
        content,
        node.mode === 'show' ? 'stop' : node.mode
      );
      throw err;
    }
    return buf.join('');
  }

  // -------------------------------------------------------------------------
  // Loops
  // -------------------------------------------------------------------------

  protected async runForeach(
    node: Extract<Node, { type: 'foreach' }>,
    scope: Scope,
    frame: Frame,
    buf: OutputBuffer
  ): Promise<void> {
    const items = toEntries(this.evaluateExpr(node.source, scope, []));
    const parentLoop = (scope as Record<string, unknown>).loop as LoopInfo | undefined;
    const count = items.length;

    for (let index = 0; index < count; index++) {
      const [key, value] = items[index];
      const loop: LoopInfo = {
        iteration: index + 1,
        index,
        remaining: count - index - 1,
        count,
        first: index === 0,
        last: index === count - 1,
        depth: (parentLoop?.depth ?? 0) + 1,
        parent: parentLoop ?? null,
      };

      const vars: Record<string, unknown> = { loop };
      vars[node.value] = value;
      if (node.key) {
        vars[node.key] = key;
      }

      if (!(await this.runIteration(node.body, scope, frame, vars, buf))) {
        return;
      }
    }
  }

  protected async runFor(
    node: Extract<Node, { type: 'for' }>,
    scope: Scope,
    frame: Frame,
    buf: OutputBuffer
  ): Promise<void> {
    // Loop variables live on a child scope but new assignments bubble to the
    // template root, like PHP variables inside a compiled for-loop.
    const loopScope = childScope(scope);
    if (node.init.trim()) {
      evaluate(node.init, loopScope);
    }

    for (;;) {
      if (node.test.trim() && !this.checkCondition(node.test, loopScope)) {
        break;
      }
      if (!(await this.runIteration(node.body, scope, frame, {}, buf, loopScope))) {
        break;
      }
      if (node.update.trim()) {
        evaluate(node.update, loopScope);
      }
    }
  }

  protected async runWhile(
    node: Extract<Node, { type: 'while' }>,
    scope: Scope,
    frame: Frame,
    buf: OutputBuffer
  ): Promise<void> {
    while (this.checkCondition(node.test, scope)) {
      if (!(await this.runIteration(node.body, scope, frame, {}, buf))) {
        break;
      }
    }
  }

  /**
   * Run one loop body. Partial output is flushed to `buf` either way (like
   * PHP's echo), and the return value reports whether the loop should keep
   * iterating.
   */
  protected async runIteration(
    body: Node[],
    scope: Scope,
    frame: Frame,
    vars: Record<string, unknown>,
    buf: OutputBuffer,
    target?: Scope
  ): Promise<boolean> {
    const loopScope = target ?? childScope(scope, vars);
    if (target && Object.keys(vars).length > 0) {
      Object.assign(loopScope, vars);
    }
    const iterationBuf: OutputBuffer = [];
    let keepGoing = true;
    try {
      await this.executeNodes(body, loopScope, frame, iterationBuf);
    } catch (err) {
      if (err instanceof BreakSignal) {
        if (err.levels > 1) {
          err.levels--;
          buf.push(...iterationBuf);
          throw err;
        }
        keepGoing = false;
      } else if (err instanceof ContinueSignal) {
        if (err.levels > 1) {
          err.levels--;
          buf.push(...iterationBuf);
          throw err;
        }
      } else {
        throw err;
      }
    }
    buf.push(...iterationBuf);
    return keepGoing;
  }

  protected async runSwitch(
    node: Extract<Node, { type: 'switch' }>,
    scope: Scope,
    frame: Frame,
    buf: OutputBuffer
  ): Promise<void> {
    const subject = this.evaluateExpr(node.expr, scope, undefined);

    let start = -1;
    let defaultAt = -1;
    for (let i = 0; i < node.cases.length; i++) {
      const arm = node.cases[i];
      if (arm.tests === null) {
        if (defaultAt === -1) {
          defaultAt = i;
        }
        continue;
      }
      if (start === -1 && arm.tests.some((test) => looseEqual(this.evaluateExpr(test, scope, undefined), subject))) {
        start = i;
      }
    }
    if (start === -1) {
      start = defaultAt;
    }
    if (start === -1) {
      return;
    }

    try {
      for (let i = start; i < node.cases.length; i++) {
        await this.executeNodes(node.cases[i].body, scope, frame, buf);
      }
    } catch (err) {
      if (err instanceof BreakSignal) {
        if (err.levels > 1) {
          err.levels--;
          throw err;
        }
        return; // switch break
      }
      throw err;
    }
  }

  protected resolveLevels(expr: string | undefined, scope: Scope): number {
    if (!expr) {
      return 1;
    }
    let value: unknown;
    try {
      value = evaluate(expr, scope);
    } catch {
      return 1;
    }
    if (typeof value === 'number' && Number.isInteger(value)) {
      return Math.max(0, value);
    }
    if (value === true) {
      return 1;
    }
    if (value === false || value === null || value === undefined || value === 0 || value === '') {
      return 0; // `@break(cond)` / `@continue(cond)` are no-ops when falsy
    }
    return 1;
  }

  // -------------------------------------------------------------------------
  // Includes / each / components
  // -------------------------------------------------------------------------

  protected async runInclude(
    node: Extract<Node, { type: 'include' }>,
    scope: Scope,
    frame: Frame,
    buf: OutputBuffer
  ): Promise<void> {
    if (node.condition !== undefined) {
      const condition = this.checkCondition(node.condition, scope);
      if (node.mode === 'when' ? !condition : condition) {
        return;
      }
    }

    const name = stringifyValue(this.evaluateExpr(node.view, scope, ''));
    if (node.mode === 'if' && this.tryResolvePath(name) === null) {
      return;
    }

    const extra = node.data ? this.toObject(this.evaluateExpr(node.data, scope, {})) : {};
    buf.push(await this.renderFile(this.resolvePath(name), childScope(scope, extra), frame.ctx));
  }

  protected async runIncludeFirst(
    node: Extract<Node, { type: 'includeFirst' }>,
    scope: Scope,
    frame: Frame,
    buf: OutputBuffer
  ): Promise<void> {
    const names = toEntries(this.evaluateExpr(node.views, scope, [])).map(([, v]) => stringifyValue(v));
    const found = names.find((name) => this.tryResolvePath(name) !== null);

    if (found === undefined) {
      throw new Error(`None of views [${names.join(', ')}] exist for @includeFirst.`);
    }

    const extra = node.data ? this.toObject(this.evaluateExpr(node.data, scope, {})) : {};
    buf.push(await this.renderFile(this.resolvePath(found), childScope(scope, extra), frame.ctx));
  }

  protected async runEach(
    node: Extract<Node, { type: 'each' }>,
    scope: Scope,
    frame: Frame,
    buf: OutputBuffer
  ): Promise<void> {
    const name = stringifyValue(this.evaluateExpr(node.view, scope, ''));
    const items = toEntries(this.evaluateExpr(node.source, scope, []));
    const keyVar = node.key ?? 'key';

    if (items.length === 0 && node.empty) {
      const emptyValue = stringifyValue(this.evaluateExpr(node.empty, scope, ''));
      if (emptyValue.startsWith('raw|')) {
        buf.push(emptyValue.slice(4));
        return;
      }
      buf.push(await this.renderFile(this.resolvePath(emptyValue), scope, frame.ctx));
      return;
    }

    const path = this.resolvePath(name);
    const parentLoop = (scope as Record<string, unknown>).loop as LoopInfo | undefined;
    const count = items.length;

    for (let index = 0; index < count; index++) {
      const [key, value] = items[index];
      const vars: Record<string, unknown> = {
        loop: {
          iteration: index + 1,
          index,
          remaining: count - index - 1,
          count,
          first: index === 0,
          last: index === count - 1,
          depth: (parentLoop?.depth ?? 0) + 1,
          parent: parentLoop ?? null,
        } satisfies LoopInfo,
        [keyVar]: key,
        [node.value]: value,
      };
      buf.push(await this.renderFile(path, childScope(scope, vars), frame.ctx));
    }
  }

  protected async runComponent(
    node: Extract<Node, { type: 'component' }>,
    scope: Scope,
    frame: Frame,
    buf: OutputBuffer
  ): Promise<void> {
    const raw = this.evaluateExpr(node.view, scope, '');

    // @component('alert') may hit a registered alias or a class handed
    // through the data; those go through the same machinery as <x-alert>.
    if (typeof raw === 'function' || (raw !== null && typeof raw === 'object')) {
      const def: ComponentDefinition =
        typeof raw === 'function'
          ? raw.prototype
            ? { kind: 'class', ctor: raw as ComponentConstructor }
            : { kind: 'factory', factory: raw as (data: Record<string, unknown>) => unknown }
          : { kind: 'instance', instance: raw };
      const { entries, slots, defaultSlot } = await this.collectDirectiveComponentInput(node, scope, frame, false);
      const out = await this.renderResolvedComponent(
        def,
        typeof raw === 'function' ? raw.name : 'component',
        entries,
        slots,
        defaultSlot,
        frame,
        false
      );
      if (out !== null) {
        buf.push(out);
      }
      return;
    }

    const name = stringifyValue(raw);
    const def = this.resolveComponentDefinition(name);

    if (def && def.kind !== 'view') {
      const { entries, slots, defaultSlot } = await this.collectDirectiveComponentInput(node, scope, frame, false);
      const out = await this.renderResolvedComponent(def, name, entries, slots, defaultSlot, frame, false);
      if (out !== null) {
        buf.push(out);
      }
      return;
    }

    if (def) {
      // Alias to a plain view name: keep the old-style contract (own data,
      // no attribute bag) but reuse the file resolution.
      const plain = await this.renderFile(
        this.resolveComponentPath(def),
        createScope(await this.directiveComponentData(node, scope, frame)),
        frame.ctx
      );
      buf.push(plain);
      return;
    }

    const componentData = await this.directiveComponentData(node, scope, frame);

    // Old-style @component: the template renders with its own data (args +
    // slots + $slot) and replaces the directive region wholesale.
    frame.ctx.componentFrames.push({ ...componentData });
    try {
      buf.push(await this.renderFile(this.resolvePath(name), createScope({ ...componentData }), frame.ctx));
    } finally {
      frame.ctx.componentFrames.pop();
    }
  }

  /** Data/slots shared by the @component directive paths (no trimming, as before). */
  private async directiveComponentData(
    node: Extract<Node, { type: 'component' }>,
    scope: Scope,
    frame: Frame
  ): Promise<Record<string, unknown>> {
    const componentData: Record<string, unknown> = node.data
      ? this.toObject(this.evaluateExpr(node.data, scope, {}))
      : {};
    for (const slot of node.slots) {
      const slotName = normalizeName(stringifyValue(this.evaluateExpr(slot.name, scope, '')));
      componentData[slotName] = new HtmlString(await this.capture(slot.body, scope, frame));
    }
    componentData.slot = new HtmlString(await this.capture(node.body, scope, frame));
    return componentData;
  }

  private async collectDirectiveComponentInput(
    node: Extract<Node, { type: 'component' }>,
    scope: Scope,
    frame: Frame,
    escape: boolean
  ): Promise<{ entries: TagEntry[]; slots: Record<string, HtmlString>; defaultSlot: HtmlString }> {
    const entries: TagEntry[] = [];
    if (node.data) {
      for (const [key, value] of Object.entries(this.toObject(this.evaluateExpr(node.data, scope, {})))) {
        entries.push([key, escape ? this.sanitizeComponentValue(value) : value, escape]);
      }
    }
    const slots: Record<string, HtmlString> = {};
    for (const slot of node.slots) {
      const slotName = normalizeName(stringifyValue(this.evaluateExpr(slot.name, scope, '')));
      slots[slotName] = new HtmlString(await this.capture(slot.body, scope, frame));
    }
    const defaultSlot = new HtmlString(await this.capture(node.body, scope, frame));
    return { entries, slots, defaultSlot };
  }

  // -------------------------------------------------------------------------
  // Component tags (<x-...>)
  // -------------------------------------------------------------------------

  protected resolveComponentDefinition(name: string): ComponentDefinition | null {
    if (name === '') {
      return null;
    }
    return this.components.resolve(name, {
      findViewOrNull: (viewName: string) => this.tryResolvePath(viewName),
    });
  }

  /** Absolute file path for a view-kind component definition. */
  protected componentFilePath(def: ComponentDefinition): string | null {
    if (def.kind !== 'view') {
      return null;
    }
    return def.view.startsWith('file:') ? def.view.slice(5) : this.tryResolvePath(def.view);
  }

  private resolveComponentPath(def: ComponentDefinition): string {
    const path = this.componentFilePath(def);
    if (path) {
      return path;
    }
    throw new Error(`Unable to locate component view [${def.kind === 'view' ? def.view : '?'}].`);
  }

  protected async runComponentTag(
    node: ComponentTagNode,
    scope: Scope,
    frame: Frame,
    buf: OutputBuffer
  ): Promise<void> {
    let name = node.name;
    let attrs = node.attrs;

    if (name === DYNAMIC_COMPONENT_TAG) {
      const index = attrs.findIndex((attr) => attr.name === 'component');
      if (index === -1) {
        throw new Error(`<x-dynamic-component> requires a component attribute on line ${node.line}.`);
      }
      const target = attrs[index];
      const value =
        target.mode === 'bound' || target.mode === 'attributes'
          ? this.evaluateExpr(target.expr ?? '', scope, '')
          : (target.value ?? this.evaluateExpr(target.expr ?? '', scope, ''));
      try {
        name = sanitizeComponentName(stringifyValue(value));
      } catch (err) {
        if (err instanceof InvalidComponentNameError) {
          throw new Error(`${err.message} Used on line ${node.line} of the view.`);
        }
        throw err;
      }
      attrs = attrs.filter((_, i) => i !== index);
    }

    const def = this.resolveComponentDefinition(name);
    if (!def) {
      throw new Error(`Unable to locate a class or view for component [${name}] on line ${node.line}.`);
    }

    const { entries, spread } = await this.evaluateTagAttributes(attrs, scope);
    const slots = await this.captureTagSlots(node, scope, frame);
    const out = await this.renderResolvedComponent(
      def,
      name,
      entries,
      slots,
      new HtmlString(''),
      frame,
      true,
      spread,
      node.body,
      scope
    );
    if (out !== null) {
      buf.push(out);
    }
  }

  /** Evaluate every tag attribute into `[name, value, bound]` entries. */
  protected async evaluateTagAttributes(
    attrs: ComponentTagAttribute[],
    scope: Scope
  ): Promise<{ entries: TagEntry[]; spread: Array<[string, unknown]> }> {
    const entries: TagEntry[] = [];
    const spread: Array<[string, unknown]> = [];

    for (const attr of attrs) {
      if (attr.mode === 'attributes') {
        const value = this.evaluateExpr(attr.expr ?? 'attributes', scope, null);
        const raw = value instanceof ComponentAttributeBag ? value.getAttributes() : this.toObject(value);
        for (const [key, item] of Object.entries(raw)) {
          spread.push([key, item]);
        }
        continue;
      }
      const resolved = this.resolveTagAttribute(attr, scope);
      entries.push([attr.name, resolved.value, resolved.bound]);
    }

    return { entries, spread };
  }

  protected resolveTagAttribute(attr: ComponentTagAttribute, scope: Scope): { value: unknown; bound: boolean } {
    switch (attr.mode) {
      case 'bool':
        return { value: true, bound: false };
      case 'static':
        return { value: attr.value ?? '', bound: false };
      case 'bound':
        return { value: this.evaluateExpr(attr.expr ?? '', scope, undefined), bound: true };
      case 'classList':
        return { value: this.buildClassList(this.evaluateExpr(attr.expr ?? '', scope, '')), bound: false };
      case 'styleList':
        return { value: this.buildStyleString(this.evaluateExpr(attr.expr ?? '', scope, '')), bound: false };
      case 'interpolate': {
        let text = '';
        for (const part of attr.parts ?? []) {
          if (part.text !== undefined) {
            text += part.text;
            continue;
          }
          const value = this.evaluateExpr(part.expr ?? '', scope, '');
          if (value instanceof HtmlString || isHtmlable(value)) {
            text += stringifyValue(value);
          } else {
            text += part.escape === false ? stringifyValue(value) : this.escapeHtml(stringifyValue(value));
          }
        }
        return { value: text, bound: false };
      }
      default:
        return { value: '', bound: false };
    }
  }

  /** Default and named slot contents, captured in the parent scope. */
  protected async captureTagSlots(
    node: ComponentTagNode,
    scope: Scope,
    frame: Frame
  ): Promise<Record<string, HtmlString>> {
    const slots: Record<string, HtmlString> = {};
    for (const slot of node.slots) {
      const resolved = slot.name ?? normalizeName(stringifyValue(this.evaluateExpr(slot.nameExpr ?? "''", scope, '')));
      if (resolved === '') {
        throw new Error(`Component slot on line ${node.line} requires a name.`);
      }
      const content = new HtmlString((await this.capture(slot.body, scope, frame)).trim());
      slots[resolved] = content;
      const camel = camelKey(resolved);
      if (camel !== resolved) {
        slots[camel] = content;
      }
    }
    return slots;
  }

  /**
   * Build and render a resolved component (class, anonymous, inline, factory
   * or pre-made instance). `escapeBound` applies Blade's
   * sanitizeComponentAttribute rule to values that arrived bound
   * (`:prop="$x"`); static markup attributes pass through untouched.
   * Returns null when the component opts out via `shouldRender()`.
   */
  protected async renderResolvedComponent(
    def: ComponentDefinition,
    name: string,
    entries: TagEntry[],
    slots: Record<string, HtmlString>,
    defaultSlot: HtmlString,
    frame: Frame,
    escapeBound: boolean = true,
    spread: Array<[string, unknown]> = [],
    body: Node[] | null = null,
    parentScope: Scope | null = null
  ): Promise<string | null> {
    const sanitize = (value: unknown, bound: boolean): unknown =>
      escapeBound && bound ? this.sanitizeComponentValue(value) : value;

    // Laravel passes constructor/prop data raw but stores bound values in
    // the $attributes bag sanitized (BladeCompiler::sanitizeComponentAttribute).
    const rawEntries = entries;
    const ownRecord: Record<string, unknown> = {};
    for (const [key, value] of rawEntries) {
      ownRecord[key] = value;
    }
    const bagEntries: TagEntry[] =
      spread.length > 0
        ? Object.entries(new ComponentAttributeBag(ownRecord).merge(Object.fromEntries(spread)).getAttributes()).map(
            ([key, value]) => [key, value, false] as TagEntry
          )
        : rawEntries.map(([key, value, bound]) => [key, sanitize(value, bound), bound]);

    if (def.kind === 'class' || def.kind === 'factory' || def.kind === 'instance') {
      const instance = await this.instantiateComponent(def, name, rawEntries, bagEntries);
      if (!instance) {
        return '';
      }

      if (typeof (instance as { withName?: unknown }).withName === 'function') {
        instance.withName(name);
      }
      if (typeof (instance as { withFactory?: unknown }).withFactory === 'function') {
        instance.withFactory(this.viewFactoryShim());
      }
      if (!(await this.componentShouldRender(instance))) {
        return null;
      }

      const view = await this.componentResolveView(instance);
      const viewData: Record<string, unknown> = {
        ...this.componentData(instance),
        attributes: instance.attributes ?? new ComponentAttributeBag(),
        ...slots,
      };
      if (body && parentScope) {
        viewData.slot = new HtmlString((await this.capture(body, parentScope, frame)).trim());
      } else {
        viewData.slot = defaultSlot;
      }

      frame.ctx.componentFrames.push({ ...viewData });
      try {
        return await this.renderComponentView(view, viewData, frame, `component:${name}`);
      } finally {
        frame.ctx.componentFrames.pop();
      }
    }

    // Anonymous / inline: every attribute is both a variable and a bag entry.
    const data: Record<string, unknown> = {};
    for (const [key, value] of rawEntries) {
      data[camelKey(key)] = value;
    }
    const viewData: Record<string, unknown> = {
      ...data,
      attributes: new ComponentAttributeBag(Object.fromEntries(bagEntries.map(([key, value]) => [key, value]))),
      ...slots,
    };
    if (body && parentScope) {
      viewData.slot = new HtmlString((await this.capture(body, parentScope, frame)).trim());
    } else {
      viewData.slot = defaultSlot;
    }

    frame.ctx.componentFrames.push({ ...viewData });
    try {
      const view = def.kind === 'inline' ? def.source : def.view;
      return await this.renderComponentView(view, viewData, frame, `component:${name}`);
    } finally {
      frame.ctx.componentFrames.pop();
    }
  }

  private async instantiateComponent(
    def: Extract<ComponentDefinition, { kind: 'class' | 'factory' | 'instance' }>,
    name: string,
    rawEntries: TagEntry[],
    bagEntries: TagEntry[]
  ): Promise<Component | null> {
    const attributeRecord: Record<string, unknown> = {};
    for (const [key, value] of bagEntries) {
      attributeRecord[key] = value;
    }

    if (def.kind === 'instance') {
      const instance = this.coerceComponent(def.instance, name);
      this.assignAttributes(instance, attributeRecord);
      return instance;
    }

    if (def.kind === 'factory') {
      const data: Record<string, unknown> = {};
      for (const [key, value] of rawEntries) {
        data[camelKey(key)] = value;
      }
      const created = def.factory({ ...data, attributes: new ComponentAttributeBag(attributeRecord) });
      const instance = this.coerceComponent(created, name);
      this.assignAttributes(instance, attributeRecord);
      return instance;
    }

    const paramNames = this.constructorParams(def.ctor);
    const data: Record<string, unknown> = {};
    const attributes: Record<string, unknown> = {};
    const sanitized = new Map(bagEntries.map(([key, value]) => [key, value]));
    for (const [key, value] of rawEntries) {
      const camel = camelKey(key);
      if (paramNames.includes(camel) || paramNames.includes(key)) {
        // Constructor-consumed names leave the bag, like Blade's
        // `$attributes->except(ignoredParameterNames())`.
        data[camel] = value;
      } else {
        attributes[key] = sanitized.get(key) ?? value;
      }
    }

    const instance = this.makeComponent(def.ctor, data, name);
    this.assignAttributes(instance, attributes);
    return instance;
  }

  private assignAttributes(instance: Component, attributes: Record<string, unknown>): void {
    if (typeof (instance as { withAttributes?: unknown }).withAttributes === 'function') {
      instance.withAttributes(attributes);
    } else {
      instance.attributes = new ComponentAttributeBag(attributes);
    }
  }

  private async componentShouldRender(instance: Component): Promise<boolean> {
    if (typeof (instance as { shouldRender?: unknown }).shouldRender !== 'function') {
      return true;
    }
    return await (instance as Component).shouldRender();
  }

  private async componentResolveView(instance: Component): Promise<ComponentRenderResult | null> {
    if (typeof (instance as { resolveView?: unknown }).resolveView === 'function') {
      return await instance.resolveView();
    }
    if (typeof (instance as { render?: unknown }).render === 'function') {
      return await (instance as { render(): ComponentRenderResult | Promise<ComponentRenderResult> }).render();
    }
    return null;
  }

  private componentData(instance: Component): Record<string, unknown> {
    if (typeof (instance as { data?: unknown }).data !== 'function') {
      return {};
    }
    return (instance as Component).data();
  }

  /** Bridge used by Component::view() when a component creates sub-views. */
  protected viewFactoryShim(): ComponentViewFactory | null {
    const target = this.resolver as unknown as {
      make?: (name: string, data?: Record<string, unknown>) => { render(): Promise<string> };
    } | null;
    const make = target?.make;
    if (!target || typeof make !== 'function') {
      return null;
    }
    const bound = make.bind(target) as (name: string, data?: Record<string, unknown>) => { render(): Promise<string> };
    return {
      make: (name: string, data: Record<string, unknown> = {}) => bound(name, data),
    };
  }

  protected makeComponent(ctor: ComponentConstructor, data: Record<string, unknown>, name: string): Component {
    const paramNames = this.constructorParams(ctor);
    try {
      return Component.resolveWith<Component>(ctor, data, this.container, paramNames);
    } catch (err) {
      throw new Error(`Unable to build component [${name}]: ${(err as Error).message}`);
    }
  }

  /** Constructor parameter names, for Blade's attribute partitioning. */
  protected constructorParams(ctor: ComponentConstructor): string[] {
    try {
      return ParameterReflector.parametersOf(ctor)
        .map((descriptor) => descriptor.name)
        .filter((name): name is string => !!name);
    } catch {
      return [];
    }
  }

  /**
   * Render the outcome of Component::render() - a view name, a `file:` path,
   * an Htmlable, a View instance, a callable or raw Blade markup.
   */
  protected async renderComponentView(
    view: ComponentRenderResult | null | undefined,
    data: Record<string, unknown>,
    frame: Frame,
    cacheKey: string
  ): Promise<string> {
    let resolved = view;

    if (typeof resolved === 'function') {
      resolved = await (resolved as (d: Record<string, unknown>) => ComponentRenderResult)(data);
    }
    if (resolved === null || resolved === undefined) {
      return '';
    }
    if (resolved instanceof HtmlString) {
      return resolved.html;
    }
    if (isHtmlable(resolved)) {
      return resolved.toHtml();
    }
    if (typeof resolved === 'object' && typeof (resolved as { render?: unknown }).render === 'function') {
      return await (resolved as { render(): string | Promise<string> }).render();
    }
    if (typeof resolved !== 'string') {
      return stringifyValue(resolved);
    }

    if (resolved.startsWith('file:')) {
      return await this.renderFile(resolved.slice(5), createScope(data), frame.ctx);
    }

    const path = this.tryResolvePath(resolved);
    if (path) {
      return await this.renderFile(path, createScope(data), frame.ctx);
    }

    // Laravel's extractBladeViewFromString: a render() result that is not a
    // known view is raw Blade markup (inline components).
    const digest = createHash('sha256').update(resolved).digest('hex').slice(0, 20);
    const ast = this.astForInline(resolved, `${cacheKey}:${digest}`);
    const inlineFrame: Frame = { ctx: frame.ctx, path: `<inline:${cacheKey}>`, extends: [] };
    const out: OutputBuffer = [];
    await this.executeNodes(ast, createScope(data), inlineFrame, out);
    return out.join('');
  }

  /** Compile (and cache by registration version) inline component markup. */
  protected astForInline(source: string, key: string): TemplateAst {
    const stamp = `v${this.registryVersion}`;
    const hit = this.inlineCache.get(key);
    if (hit && hit.key === stamp) {
      return hit.ast;
    }
    const ast = this.compiler.compile(source);
    this.inlineCache.set(key, { key: stamp, ast });
    return ast;
  }

  /** Values from the component stack for @aware, innermost first. */
  protected getConsumableComponentData(ctx: RenderCtx, key: string, fallback?: unknown): unknown {
    for (let i = ctx.componentFrames.length - 1; i >= 0; i--) {
      const frame = ctx.componentFrames[i];
      if (Object.prototype.hasOwnProperty.call(frame, key)) {
        return frame[key];
      }
    }
    return fallback;
  }

  /** Blade's `sanitizeComponentAttribute`: strings enter escaped. */
  protected sanitizeComponentValue(value: unknown): unknown {
    if (typeof value === 'string') {
      return this.escapeHtml(value);
    }
    if (isHtmlable(value)) {
      return value.toHtml();
    }
    return value;
  }

  // -------------------------------------------------------------------------
  // Conditional directive blocks (@auth / @can / @env / @session / ...)
  // -------------------------------------------------------------------------

  protected async runBlock(
    node: Extract<Node, { type: 'block' }>,
    scope: Scope,
    frame: Frame,
    buf: OutputBuffer
  ): Promise<void> {
    for (const branch of node.branches) {
      if (branch.test === null) {
        await this.executeNodes(branch.body, scope, frame, buf);
        return;
      }

      if (branch.test.kind === 'session' || branch.test.kind === 'context') {
        const lookup = this.resolveValueBlock(branch.test, scope);
        if (lookup.hit) {
          await this.executeNodes(branch.body, childScope(scope, { value: lookup.value }), frame, buf);
          return;
        }
        continue;
      }

      if (await this.evalBlockTest(branch.test, scope)) {
        await this.executeNodes(branch.body, scope, frame, buf);
        return;
      }
    }
  }

  /** True-body branch condition for @auth/@guest, @can-family and @env. */
  protected async evalBlockTest(test: BlockTest, scope: Scope): Promise<boolean> {
    switch (test.kind) {
      case 'auth': {
        const guard = test.guard ? stringifyValue(this.evaluateExpr(test.guard, scope, '')) : '';
        if (!this.authResolver) {
          return test.guest;
        }
        let check = false;
        try {
          check = await Promise.resolve(this.authResolver(guard || undefined));
        } catch {
          check = false;
        }
        return test.guest ? !check : check;
      }

      case 'can': {
        if (!this.gateResolver) {
          return false;
        }
        const abilities =
          test.mode === 'canany'
            ? toIterable(this.evaluateExpr(test.ability, scope, [])).map((ability) => stringifyValue(ability))
            : [stringifyValue(this.evaluateExpr(test.ability, scope, ''))];
        const args = test.args
          ? splitArgs(test.args)
              .filter((arg) => arg !== '')
              .map((arg) => this.evaluateExpr(arg, scope, undefined))
          : [];
        try {
          return await Promise.resolve(this.gateResolver(test.mode, abilities, args));
        } catch {
          return false;
        }
      }

      case 'env': {
        if (!this.environmentResolver) {
          return false;
        }
        const names = splitArgs(test.environments)
          .filter((name) => name !== '')
          .map((name) => stringifyValue(this.evaluateExpr(name, scope, '')));
        try {
          return await Promise.resolve(this.environmentResolver(names));
        } catch {
          return false;
        }
      }

      default:
        return false;
    }
  }

  /** @session / @context blocks: `{ hit, value }` from the bound store. */
  protected resolveValueBlock(
    test: Extract<BlockTest, { kind: 'session' | 'context' }>,
    scope: Scope
  ): { hit: boolean; value?: unknown } {
    const key = stringifyValue(this.evaluateExpr(test.key, scope, ''));
    const fallback = test.default !== undefined ? this.evaluateExpr(test.default, scope, undefined) : undefined;

    if (test.kind === 'context') {
      if (!this.contextResolver) {
        return { hit: false };
      }
      try {
        const value = this.contextResolver(key, fallback);
        return value === undefined || value === null ? { hit: false } : { hit: true, value };
      } catch {
        return { hit: false };
      }
    }

    const store = this.activeSessionStore();
    if (!store || !store.has(key)) {
      return { hit: false };
    }
    return { hit: true, value: store.get(key, fallback) };
  }

  protected activeSessionStore(): ViewSessionStore | null {
    if (!this.sessionResolver) {
      return null;
    }
    let store: ViewSessionStore | Record<string, unknown> | null | undefined;
    try {
      store = this.sessionResolver();
    } catch {
      return null;
    }
    if (store === null || store === undefined) {
      return null;
    }
    if (
      typeof (store as ViewSessionStore).has === 'function' &&
      typeof (store as ViewSessionStore).get === 'function'
    ) {
      return store as ViewSessionStore;
    }
    const record = store as Record<string, unknown>;
    return {
      has: (key: string) => key in record && record[key] !== undefined,
      get: (key: string, fallback?: unknown) => (key in record ? record[key] : fallback),
    };
  }

  /**
   * Resolve a `@use` source to a value: the engine's class registry first,
   * then the service container (mirroring PHP's `use` + `app()` lookup).
   */
  protected resolveViewUse(source: string, scope: Scope): unknown {
    if (this.viewUses.has(source)) {
      return this.viewUses.get(source);
    }
    if (this.container) {
      try {
        return this.container.make(source);
      } catch {
        // Unbound abstracts are simply not importable; the name stays unset.
      }
    }
    const short = shortName(source);
    if (short !== source && short in scope) {
      return (scope as Record<string, unknown>)[short];
    }
    return undefined;
  }

  private coerceComponent(value: unknown, name: string): Component {
    if (value instanceof Component) {
      return value;
    }
    if (value && typeof value === 'object') {
      return value as Component;
    }
    throw new Error(`Component [${name}] factory must return a Component instance.`);
  }

  // -------------------------------------------------------------------------
  // Custom directives
  // -------------------------------------------------------------------------

  protected async runCustomDirective(node: Extract<Node, { type: 'directive' }>, scope: Scope): Promise<string> {
    const handler = this.directives.get(node.name.toLowerCase());
    if (!handler) {
      return node.args !== undefined ? `@${node.name}(${node.args})` : `@${node.name}`;
    }

    const ctx: DirectiveContext = {
      evaluate: (expr: string) => evaluate(expr, scope),
      escape: (value: unknown) => this.escapeHtml(stringifyValue(value)),
      data: this.flattenScope(scope),
    };

    const rendered = await handler(node.args ?? '', ctx);
    return stringifyValue(rendered);
  }

  // -------------------------------------------------------------------------
  // Sections
  // -------------------------------------------------------------------------

  /**
   * Fold a stopped section into the map with Blade's rules: plain stops
   * replace the `@parent` placeholder inside the existing content (or win
   * outright when nothing exists yet), `@append` concatenates after the
   * existing content, and `@overwrite` replaces unconditionally.
   */
  protected storeSection(
    ctx: RenderCtx,
    name: string,
    content: string,
    mode: 'stop' | 'show' | 'append' | 'overwrite'
  ): void {
    const existing = ctx.sections.get(name);

    if (mode === 'append') {
      ctx.sections.set(name, (existing ?? '') + content);
      return;
    }
    if (mode === 'overwrite') {
      ctx.sections.set(name, content);
      return;
    }
    if (existing === undefined) {
      ctx.sections.set(name, content);
      return;
    }
    ctx.sections.set(name, existing.split(PARENT_MARKER).join(content));
  }

  /** Render the folded value of a section, mirroring Factory::yieldContent. */
  protected yieldSection(ctx: RenderCtx, name: string, fallback: string = ''): string {
    const content = ctx.sections.has(name) ? (ctx.sections.get(name) as string) : fallback;
    return content.split(PARENT_MARKER).join('');
  }

  // -------------------------------------------------------------------------
  // Forms, i18n, attribute helpers
  // -------------------------------------------------------------------------

  protected resolveCsrfToken(scope: Scope): string {
    const fromData = (scope as Record<string, unknown>)._token ?? (scope as Record<string, unknown>).csrf_token;
    if (typeof fromData === 'string' && fromData !== '') {
      return fromData;
    }
    if (this.csrfTokenResolver) {
      try {
        return this.csrfTokenResolver() ?? '';
      } catch {
        return '';
      }
    }
    return '';
  }

  protected translate(key: string, number?: number, replace?: Record<string, unknown>): string | null {
    if (!this.translator) {
      return null;
    }
    try {
      const value = this.translator(key, number, replace);
      return value === null || value === undefined ? null : value;
    } catch {
      return null;
    }
  }

  /**
   * Find the first validation message for a field. Accepts the plain
   * `Record<string, string | string[]>` produced by serialized bags as well
   * as Map-backed and MessageBag/ViewErrorBag-shaped (`first(key)`)
   * containers. When a bag name is given (`@error('email', 'register')`),
   * ViewErrorBag-shaped containers answer from that named bag - unknown
   * bags are empty, so the block simply does not render.
   */
  protected firstErrorMessage(scope: Scope, field: string, bag?: string): string | null {
    const errors = (scope as Record<string, unknown>).errors;
    if (errors === null || errors === undefined) {
      return null;
    }

    let container: unknown = errors;
    if (bag) {
      if (typeof (errors as any).getBag === 'function') {
        container = (errors as any).getBag(bag);
      } else if (typeof errors === 'object' && !Array.isArray(errors)) {
        const named = (errors as Record<string, unknown>)[bag];
        if (named === null || named === undefined) {
          return null;
        }
        container = named;
      }
    }

    let entry: unknown;
    if (container instanceof Map) {
      entry = container.get(field);
    } else if (typeof (container as any).first === 'function') {
      entry = (container as any).first(field);
    } else if (typeof container === 'object' && container !== null) {
      const record = container as Record<string, unknown>;
      entry = record[field];

      // The serialized ViewErrorBag map ({ name: { field: [...] } }) keeps
      // its messages under `default` when no bag argument was given
      if (
        entry === undefined &&
        typeof record.default === 'object' &&
        record.default !== null &&
        !Array.isArray(record.default)
      ) {
        entry = (record.default as Record<string, unknown>)[field];
      }
    }

    if (entry === null || entry === undefined || entry === false || entry === '') {
      return null;
    }
    if (Array.isArray(entry)) {
      return entry.length > 0 ? stringifyValue(entry[0]) : null;
    }
    return stringifyValue(entry);
  }

  /** Blade's `@class([...])` helper. */
  protected buildClassList(value: unknown): string {
    const classes: string[] = [];
    const walk = (item: unknown): void => {
      if (item === null || item === undefined || item === false) {
        return;
      }
      if (typeof item === 'string') {
        classes.push(...item.split(/\s+/).filter(Boolean));
        return;
      }
      if (typeof item === 'number' || typeof item === 'boolean') {
        classes.push(String(item));
        return;
      }
      if (Array.isArray(item)) {
        item.forEach(walk);
        return;
      }
      if (item instanceof Map) {
        for (const [cls, gate] of item.entries()) {
          if (typeof cls === 'number') {
            walk(gate); // positional entry: the value is the class list
          } else if (gate) {
            walk(cls);
          }
        }
        return;
      }
      if (typeof item === 'object') {
        for (const [cls, gate] of Object.entries(item as Record<string, unknown>)) {
          if (/^\d+$/.test(cls)) {
            walk(gate);
          } else if (gate) {
            walk(cls);
          }
        }
      }
    };
    walk(value);
    return classes.map((cls) => this.escapeHtml(cls)).join(' ');
  }

  /** Blade's `@style([...])` helper. */
  protected buildStyleString(value: unknown): string {
    const declarations: string[] = [];
    const add = (text: string): void => {
      const trimmed = text.trim();
      if (trimmed !== '') {
        declarations.push(trimmed);
      }
    };

    if (typeof value === 'string') {
      add(value);
    } else {
      this.collectStylePairs(value, add);
    }

    return declarations.map((decl) => this.escapeHtml(decl)).join('; ');
  }

  private collectStylePairs(source: unknown, add: (text: string) => void): void {
    if (source === null || source === undefined || typeof source !== 'object') {
      return;
    }
    if (Array.isArray(source)) {
      for (const item of source) {
        if (typeof item === 'string') {
          add(item);
        } else {
          this.collectStylePairs(item, add);
        }
      }
      return;
    }
    const entries: Iterable<[unknown, unknown]> =
      source instanceof Map ? source.entries() : Object.entries(source as Record<string, unknown>);
    for (const [prop, val] of entries) {
      if (typeof prop === 'number' || /^\d+$/.test(String(prop))) {
        // positional entry: a full declaration string or a nested pair list
        if (typeof val === 'string') {
          add(val);
        } else {
          this.collectStylePairs(val, add);
        }
        continue;
      }
      if (val !== null && val !== undefined && val !== false && val !== '') {
        add(`${prop}: ${stringifyValue(val)}`);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Shared evaluation helpers
  // -------------------------------------------------------------------------

  /** Truthiness for condition positions; expression errors count as false. */
  protected checkCondition(expr: string, scope: Scope): boolean {
    try {
      return !!evaluate(expr, scope);
    } catch (err) {
      if (err instanceof UndefinedVariableError || err instanceof ExpressionError) {
        return false;
      }
      throw err;
    }
  }

  /** Evaluate an argument expression, falling back on template errors. */
  protected evaluateExpr(expr: string, scope: Scope, fallback: unknown): unknown {
    try {
      return evaluate(expr, scope);
    } catch (err) {
      if (err instanceof UndefinedVariableError || err instanceof ExpressionError) {
        return fallback;
      }
      throw err;
    }
  }

  protected toObject(value: unknown): Record<string, unknown> {
    if (value instanceof Map) {
      return Object.fromEntries(value.entries());
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return { ...(value as Record<string, unknown>) };
    }
    if (Array.isArray(value)) {
      return Object.fromEntries(value.entries());
    }
    return {};
  }

  /** Materialize the scope prototype chain into a plain object (innermost wins). */
  protected flattenScope(scope: Scope): Record<string, unknown> {
    const chain: Scope[] = [];
    let current: Scope | null = scope;
    while (current) {
      chain.unshift(current);
      current = Object.getPrototypeOf(current) as Scope | null;
    }
    const data: Record<string, unknown> = {};
    for (const level of chain) {
      // Object.assign copies own enumerable properties; scopes are
      // null-prototype objects, so this materializes the chain in order.
      Object.assign(data, level);
    }
    return data;
  }

  /** HTML-escape like Blade's `e()`: quotes included, single quotes as `&#039;`. */
  protected escapeHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  protected stripParentMarkers(output: string): string {
    return output.split(PARENT_MARKER).join('');
  }

  /**
   * Blade's JSON encoding: @json / @js emit JSON_HEX_TAG | JSON_HEX_APOS |
   * JSON_HEX_AMP | JSON_HEX_QUOT style escapes so the output is safe to drop
   * into scripts and attributes, plus the U+2028/U+2029 line separator fixes.
   */
  protected jsonEncodeHtmlSafe(value: unknown): string {
    let json: string;
    try {
      json = JSON.stringify(value === undefined ? null : value) ?? 'null';
    } catch {
      json = 'null';
    }
    return json
      .replace(/\\"/g, '\\u0022')
      .replace(/</g, '\\u003C')
      .replace(/>/g, '\\u003E')
      .replace(/&/g, '\\u0026')
      .replace(/'/g, '\\u0027')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
  }

  /**
   * Convert sandbox values to their PHP-ish JSON shape: Maps with string
   * keys encode as objects (associative arrays), Sets and other Maps as
   * arrays, Dates as ISO strings and Htmlables as their markup.
   */
  protected normalizeJson(value: unknown): unknown {
    if (value instanceof Map) {
      const allStrings = [...value.keys()].every((key) => typeof key === 'string');
      if (allStrings) {
        const out: Record<string, unknown> = {};
        for (const [key, item] of value.entries()) {
          out[key] = this.normalizeJson(item);
        }
        return out;
      }
      return [...value.values()].map((item) => this.normalizeJson(item));
    }
    if (value instanceof Set) {
      return [...value.values()].map((item) => this.normalizeJson(item));
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.normalizeJson(item));
    }
    if (value && typeof value === 'object') {
      if (value instanceof Date) {
        return value.toISOString();
      }
      if (isHtmlable(value)) {
        return value.toHtml();
      }
      if (value instanceof HtmlString) {
        return value.html;
      }
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        out[key] = this.normalizeJson(item);
      }
      return out;
    }
    return value === undefined ? null : value;
  }
}

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

/** The quoted literal behind an argument expression, when it is static. */
function literalString(expr: string | undefined): string | null {
  if (!expr) {
    return null;
  }
  const match = /^\s*(['"])(.*?)\1\s*$/.exec(expr);
  return match ? match[2] : null;
}

/** Default `@use` alias: the last segment of a class/module path. */
function shortName(source: string): string {
  const segments = source.split(/[./\\]+/);
  const last = (segments[segments.length - 1] ?? source).replace(/^\$/, '');
  return last === '' ? source : last;
}

/** camelCase -> kebab-case, for @props attribute matching. */
function kebabKey(name: string): string {
  return name.replace(/[A-Z]/g, (chr) => `-${chr.toLowerCase()}`);
}
