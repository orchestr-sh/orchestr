/**
 * Ast - Compiled template node types.
 *
 * The Blade-compatible compiler parses view source into a plain,
 * JSON-serializable abstract syntax tree. Keeping the tree free of
 * functions/closures is what allows the compiled output to be written to
 * the disk view cache (see ViewCache) and re-read on later renders.
 *
 * Mirrors the compiled PHP Blade emits, minus the `eval`: nothing in here
 * is executable source, the CompilerEngine interprets these nodes.
 */

/** Literal markup passed through untouched. */
export interface TextNode {
  type: 'text';
  value: string;
}

/** `{{ expr }}` (escaped) or `{!! expr !!}` (raw). */
export interface EchoNode {
  type: 'echo';
  expr: string;
  escape: boolean;
}

/** `@if / @elseif / @else`; a branch with `test === null` is the else arm. */
export interface IfNode {
  type: 'if';
  branches: Array<{ test: string | null; body: Node[] }>;
}

/** `@foreach (expr as $value)` / `@foreach (expr as $key => $value)`. */
export interface ForeachNode {
  type: 'foreach';
  source: string;
  value: string;
  key?: string;
  body: Node[];
}

/** `@for (init; test; update)`. */
export interface ForNode {
  type: 'for';
  init: string;
  test: string;
  update: string;
  body: Node[];
}

/** `@while (test)`. */
export interface WhileNode {
  type: 'while';
  test: string;
  body: Node[];
}

/** `@switch` block; `tests: null` marks the `@default` arm. */
export interface SwitchNode {
  type: 'switch';
  expr: string;
  cases: Array<{ tests: string[] | null; body: Node[] }>;
}

/** `@break` / `@continue` with an optional level expression. */
export interface ControlNode {
  type: 'control';
  action: 'break' | 'continue';
  levels?: string;
}

/** `@extends('layout', data?)` - the chain renders after this file's body. */
export interface ExtendsNode {
  type: 'extends';
  view: string;
  data?: string;
}

/**
 * `@section('name') ... @endsection` (or the inline `@section('name', 'v')`
 * form). `mode` records which closing directive ended the block.
 */
export interface SectionNode {
  type: 'section';
  name: string;
  inline?: string;
  body: Node[];
  mode: 'stop' | 'show' | 'append' | 'overwrite';
}

/** `@yield('name', 'default')`. */
export interface YieldNode {
  type: 'yield';
  name: string;
  default?: string;
}

/** `@parent` - placeholder resolved from an ancestor section at yield time. */
export interface ParentNode {
  type: 'parent';
}

/** `@hasSection('x')` / `@sectionMissing('x')` with optional `@else`. */
export interface SectionCheckNode {
  type: 'sectionCheck';
  name: string;
  missing: boolean;
  body: Node[];
  else?: Node[];
}

/** `@include`, `@includeIf`, `@includeWhen`, `@includeUnless`, `@each`. */
export interface IncludeNode {
  type: 'include';
  view: string;
  data?: string;
  mode: 'include' | 'if' | 'when' | 'unless';
  condition?: string;
}

/** `@includeFirst(['a', 'b'], data?)`. */
export interface IncludeFirstNode {
  type: 'includeFirst';
  views: string;
  data?: string;
}

/** `@each('view', items, 'value', 'key?'?)`. */
export interface EachNode {
  type: 'each';
  view: string;
  source: string;
  value: string;
  key?: string;
  empty?: string;
}

/** `@push('name')` / `@pushOnce` / `@prepend('name')` blocks. */
export interface PushNode {
  type: 'push';
  stack: string;
  body: Node[];
  mode: 'push' | 'prepend';
  once?: boolean;
  onceId?: string;
}

/** `@stack('name')`. */
export interface StackNode {
  type: 'stack';
  name: string;
}

/** `@once ... @endonce`; `id` is unique per template and occurrence. */
export interface OnceNode {
  type: 'once';
  id: string;
  /** Explicit `@once('key')` identifier; overrides the generated one. */
  name?: string;
  body: Node[];
}

/** `@component('view', data?)` with any `@slot` blocks collected. */
export interface ComponentNode {
  type: 'component';
  view: string;
  data?: string;
  slots: Array<{ name: string; body: Node[] }>;
  body: Node[];
}

/**
 * Condition of a `block` node. Each kind resolves at render time through an
 * engine-provided resolver (auth guard, gate, application environment,
 * session store, log context); `null` marks the `@else` arm.
 */
export type BlockTest =
  | { kind: 'auth'; guest: boolean; guard?: string }
  | { kind: 'can'; mode: 'can' | 'cannot' | 'canany'; ability: string; args?: string }
  | { kind: 'env'; environments: string }
  | { kind: 'session'; key: string; default?: string }
  | { kind: 'context'; key: string; default?: string };

/**
 * `@auth/@guest/@can/@cannot/@canany/@env/@production/@session/@context`
 * blocks. Every branch carries a test (or null for `@else` /
 * `@elseauth`-style arms resolved to their kind) and renders like an `@if`
 * chain: the first branch whose test passes wins.
 */
export interface BlockNode {
  type: 'block';
  /** Opening directive name, used for actionable error messages. */
  label: string;
  branches: Array<{ test: BlockTest | null; body: Node[] }>;
}

/** `@fragment('name', data?) ... @endfragment` - captured, echoable chunk. */
export interface FragmentNode {
  type: 'fragment';
  name: string;
  data?: string;
  body: Node[];
}

/** `@use('Source')` / `@use('Source', 'Alias')` / `@use([...])`. */
export interface UseNode {
  type: 'use';
  entries: Array<{ source: string; alias?: string }>;
}

/** `@aware(['type' => 'info', 'color'])` inside a component view. */
export interface AwareNode {
  type: 'aware';
  expr: string;
}

/** `@js(expr)` - JSON encoded for safe embedding in JavaScript contexts. */
export interface JsNode {
  type: 'js';
  expr: string;
}

/** One attribute of an `<x-name>` tag, classified per Blade's rules. */
export interface ComponentTagAttribute {
  /** Final attribute name (keeps `@`/`:` sigils; `::foo` unescapes to `:foo`). */
  name: string;
  mode: 'static' | 'bound' | 'bool' | 'interpolate' | 'classList' | 'styleList' | 'attributes';
  /** static / interpolate-literal text */
  value?: string;
  /** bound / classList / styleList / attributes expression source */
  expr?: string;
  /** interpolate parts: literal text and `{{ }}` / `{!! !!}` echoes */
  parts?: Array<{ text?: string; expr?: string; escape?: boolean }>;
}

/** `<x-slot name="footer" ...>` (or `<x-slot:footer>`) inside a component tag. */
export interface ComponentSlotNode {
  /** Static slot name, or null when bound via `:name`. */
  name: string | null;
  nameExpr?: string;
  attrs: ComponentTagAttribute[];
  body: Node[];
}

/**
 * `<x-alert ...>`, `<x-alert ... />` and `<x-dynamic-component ...>` tags.
 * `name` is the raw tag name (after `x-`), validated at parse time so
 * dynamic-looking or path-traversing names never reach the resolver.
 */
export interface ComponentTagNode {
  type: 'componentTag';
  name: string;
  /** 1-based line of the opening tag, for actionable runtime errors. */
  line: number;
  attrs: ComponentTagAttribute[];
  slots: ComponentSlotNode[];
  body: Node[];
}

/** `@props(['type' => 'info'])` inside a component view. */
export interface PropsNode {
  type: 'props';
  expr: string;
}

/** `@csrf` hidden input. */
export interface CsrfNode {
  type: 'csrf';
}

/** `@method('PUT')` hidden input. */
export interface MethodNode {
  type: 'method';
  expr: string;
}

/** `@error('field', 'bag') ... @enderror`, `$message` available in the body. */
export interface ErrorNode {
  type: 'error';
  field: string;
  /** Optional named error bag (Laravel's second @error argument) */
  bag?: string;
  body: Node[];
  else?: Node[];
}

/** `@php ... @endphp`; each entry is an assignment expression. */
export interface PhpNode {
  type: 'php';
  statements: string[];
}

/** `@json(expr)`. */
export interface JsonNode {
  type: 'json';
  expr: string;
}

/** `@class([...])` / `@style([...])` attribute-string helpers. */
export interface AttrJoinNode {
  type: 'attrJoin';
  helper: 'class' | 'style';
  expr: string;
}

/** `@checked(expr)` and friends - emit the attribute name when truthy. */
export interface FlagNode {
  type: 'flag';
  attribute: string;
  expr: string;
}

/** `@lang('key')` / `@choice('key', number)`. */
export interface LangNode {
  type: 'lang';
  expr: string;
  replace?: string;
}

export interface ChoiceNode {
  type: 'choice';
  expr: string;
  number: string;
  replace?: string;
}

/**
 * A registered custom directive (`View.directive('name', handler)`).
 * Unregistered `@names` never reach here; they compile to TextNodes.
 */
export interface DirectiveNode {
  type: 'directive';
  name: string;
  args?: string;
}

export type Node =
  | TextNode
  | EchoNode
  | IfNode
  | ForeachNode
  | ForNode
  | WhileNode
  | SwitchNode
  | ControlNode
  | ExtendsNode
  | SectionNode
  | YieldNode
  | ParentNode
  | SectionCheckNode
  | IncludeNode
  | IncludeFirstNode
  | EachNode
  | PushNode
  | StackNode
  | OnceNode
  | ComponentNode
  | ComponentTagNode
  | BlockNode
  | FragmentNode
  | UseNode
  | AwareNode
  | JsNode
  | PropsNode
  | CsrfNode
  | MethodNode
  | ErrorNode
  | PhpNode
  | JsonNode
  | AttrJoinNode
  | FlagNode
  | LangNode
  | ChoiceNode
  | DirectiveNode;

export type TemplateAst = Node[];
