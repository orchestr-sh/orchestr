/**
 * ComponentAttributeBag - the `$attributes` variable inside component views.
 *
 * Holds the attributes that survived prop/constructor partitioning on an
 * `<x-...>` tag, renders them back to HTML, and supports Blade's merging
 * rules: `merge()` fills in component defaults (with `class` / `style`
 * combined rather than overwritten), while `only()` / `except()` /
 * `get()` / `has()` filter or read the raw values.
 *
 * Mirrors Illuminate\View\ComponentAttributeBag.
 */

export interface HtmlableValue {
  toHtml(): string;
}

/** Structural Htmlable check so the bag never imports the engine. */
export function isHtmlable(value: unknown): value is HtmlableValue {
  return typeof value === 'object' && value !== null && typeof (value as HtmlableValue).toHtml === 'function';
}

/** Blade's `e()` for attribute defaults; Htmlable/null/bool values pass. */
export function escapeAttributeDefault(value: unknown): unknown {
  if (value === null || value === undefined || typeof value === 'boolean' || isHtmlable(value)) {
    return value;
  }
  return escapeHtml(value);
}

/** HTML-escape like Blade's `e()`: quotes included, single quotes as `&#039;`. */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function kebab(value: string): string {
  return value.replace(/[A-Z]/g, (chr) => `-${chr.toLowerCase()}`);
}

function camel(value: string): string {
  return value.replace(/[-_](\w)/g, (_m, chr: string) => chr.toUpperCase());
}

function toList(keys: string | string[] | null | undefined): string[] | null {
  if (keys === null || keys === undefined) {
    return null;
  }
  if (Array.isArray(keys)) {
    return keys.map(String);
  }
  return String(keys).split(/\s+/).filter(Boolean);
}

/**
 * PHP-array shaped values arrive as Maps from the expression sandbox; bag
 * APIs accept Maps, objects and arrays interchangeably.
 */
function toRecord(value: unknown): Record<string, unknown> {
  if (value instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of value.entries()) {
      out[String(key)] = item;
    }
    return out;
  }
  if (Array.isArray(value)) {
    return Object.fromEntries(value.entries());
  }
  if (value && typeof value === 'object') {
    return { ...(value as Record<string, unknown>) };
  }
  return {};
}

/** Combine class strings: defaults first, then the component's own value. */
function mergeClasses(defaults: unknown, existing: unknown): string {
  const own = typeof existing === 'string' ? existing : Array.isArray(existing) ? existing.join(' ') : '';
  const list =
    typeof defaults === 'string' ? defaults : defaults === null || defaults === undefined ? '' : String(defaults);
  const seen: string[] = [];
  for (const part of `${list} ${own}`.split(/\s+/)) {
    if (part !== '' && !seen.includes(part)) {
      seen.push(part);
    }
  }
  return seen.join(' ');
}

export class ComponentAttributeBag {
  protected attributes: Record<string, unknown> = {};

  constructor(attributes: Record<string, unknown> | Map<unknown, unknown> = {}) {
    this.setAttributes(toRecord(attributes));
  }

  /** All raw attribute values (Blade's `all()` / `getAttributes()`). */
  all(keys?: string | string[]): Record<string, unknown> {
    const list = toList(keys);
    return list === null ? { ...this.attributes } : this.only(list).toArray();
  }

  toArray(): Record<string, unknown> {
    return { ...this.attributes };
  }

  getAttributes(): Record<string, unknown> {
    return this.attributes;
  }

  /**
   * Replace the underlying attributes. A nested `attributes` entry (from a
   * `{{ $attributes }}` spread on a component tag) is merged as defaults,
   * exactly like Laravel's setAttributes.
   */
  setAttributes(attributes: Record<string, unknown>): void {
    if (attributes.attributes instanceof ComponentAttributeBag) {
      const parentBag = attributes.attributes;
      const rest = { ...attributes };
      delete rest.attributes;
      // The tag's own attributes win over spread parent values; class/style
      // combine with the parent's classes first.
      this.attributes = new ComponentAttributeBag(rest).merge(parentBag.getAttributes()).getAttributes();
      return;
    }
    this.attributes = { ...attributes };
  }

  get(key: string, fallback?: unknown): unknown {
    return key in this.attributes ? this.attributes[key] : fallback;
  }

  has(key: string): boolean {
    return key in this.attributes && this.attributes[key] !== undefined;
  }

  hasAny(keys: string[]): boolean {
    return keys.some((key) => this.has(key));
  }

  /** Value of the first attribute, like Blade's `first()`. */
  first(fallback?: unknown): unknown {
    const keys = Object.keys(this.attributes);
    return keys.length > 0 ? this.attributes[keys[0]] : fallback;
  }

  only(keys: string | string[]): ComponentAttributeBag {
    const list = toList(keys) ?? [];
    const values: Record<string, unknown> = {};
    for (const key of list) {
      if (key in this.attributes) {
        values[key] = this.attributes[key];
      }
    }
    return new ComponentAttributeBag(values);
  }

  except(keys: string | string[]): ComponentAttributeBag {
    const list = toList(keys) ?? [];
    const values: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(this.attributes)) {
      if (!list.includes(key)) {
        values[key] = value;
      }
    }
    return new ComponentAttributeBag(values);
  }

  filter(predicate: (value: unknown, key: string) => unknown): ComponentAttributeBag {
    const values: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(this.attributes)) {
      if (predicate(value, key)) {
        values[key] = value;
      }
    }
    return new ComponentAttributeBag(values);
  }

  whereStartsWith(needles: string | string[]): ComponentAttributeBag {
    const list = Array.isArray(needles) ? needles : [needles];
    return this.filter((_v, key) => list.some((needle) => key.startsWith(needle)));
  }

  thatStartWith(needles: string | string[]): ComponentAttributeBag {
    return this.whereStartsWith(needles);
  }

  whereDoesntStartWith(needles: string | string[]): ComponentAttributeBag {
    const list = Array.isArray(needles) ? needles : [needles];
    return this.filter((_v, key) => !list.some((needle) => key.startsWith(needle)));
  }

  /** Merge conditional class declarations (`$attributes->class([...])`). */
  class(classList: unknown): ComponentAttributeBag {
    return this.merge({ class: stringifyCssList(classList, 'class') });
  }

  /** Merge CSS declarations (`$attributes->style([...])`). */
  style(styleList: unknown): ComponentAttributeBag {
    return this.merge({ style: stringifyCssList(styleList, 'style') });
  }

  onlyProps(keys: unknown[] | Record<string, unknown>): ComponentAttributeBag {
    return this.only(ComponentAttributeBag.extractPropNames(keys));
  }

  exceptProps(keys: unknown[] | Record<string, unknown>): ComponentAttributeBag {
    return this.except(ComponentAttributeBag.extractPropNames(keys));
  }

  /**
   * Fill in component-owned defaults: existing attributes win, while
   * `class` / `style` are combined (defaults first) instead of replaced.
   */
  merge(defaultsInput: Record<string, unknown> | Map<unknown, unknown> = {}): ComponentAttributeBag {
    const defaults = toRecord(defaultsInput);
    const escapedDefaults: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(defaults)) {
      escapedDefaults[key] = escapeAttributeDefault(value);
    }

    const merged: Record<string, unknown> = { ...escapedDefaults };
    for (const [key, value] of Object.entries(this.attributes)) {
      if (key === 'class') {
        merged[key] = mergeClasses(escapedDefaults[key], value);
      } else if (key === 'style') {
        const base = String(escapedDefaults[key] ?? '').trim();
        const own = String(value ?? '').trim();
        const finish = (text: string): string => (text === '' || text.endsWith(';') ? text : `${text};`);
        merged[key] = [finish(base), finish(own)].filter(Boolean).join(' ');
      } else {
        merged[key] = value;
      }
    }

    return new ComponentAttributeBag(merged);
  }

  isEmpty(): boolean {
    return this.toHtml().trim() === '';
  }

  isNotEmpty(): boolean {
    return !this.isEmpty();
  }

  /**
   * Set the extra attributes a class component exposes; a bag already
   * attached to the component is re-created (Laravel's withAttributes).
   */
  withAttributes(attributes: Record<string, unknown>): ComponentAttributeBag {
    return new ComponentAttributeBag(attributes);
  }

  /**
   * Prop names from an @props expression: declared keys plus their
   * kebab-case spellings (Blade's extractPropNames).
   */
  static extractPropNames(keys: unknown[] | Record<string, unknown>): string[] {
    const props: string[] = [];
    const add = (name: string): void => {
      props.push(name);
      props.push(kebab(name));
    };
    if (Array.isArray(keys)) {
      for (const key of keys) {
        add(String(key));
      }
      return props;
    }
    for (const key of Object.keys(keys ?? {})) {
      add(key);
    }
    return props;
  }

  /** Render as an HTML attribute string (leading space stripped). */
  toHtml(): string {
    let out = '';
    for (const [key, value] of Object.entries(this.attributes)) {
      if (value === false || value === null || value === undefined) {
        continue;
      }
      let text: string;
      if (value === true) {
        text = key === 'x-data' || key.startsWith('wire:') ? '' : key;
      } else if (Array.isArray(value)) {
        text = value.map((item) => String(item)).join(' ');
      } else if (isHtmlable(value)) {
        text = value.toHtml();
      } else {
        text = String(value);
      }
      out += ` ${key}="${text.replace(/"/g, '\\"').trim()}"`;
    }
    return out.trim();
  }

  toString(): string {
    return this.toHtml();
  }
}

/**
 * Render `@class([...])`/`@style([...])`-shaped input to a joined string.
 * Class lists treat object keys as conditions (`{'hidden': $isHidden}`);
 * style lists treat them as declarations (`{color: 'red'}` → `color: red`).
 * Falsy entries drop out; numeric keys unwrap nested lists.
 */
export function stringifyCssList(input: unknown, kind: 'class' | 'style'): string {
  const items: unknown[] = Array.isArray(input) ? input : [input];
  const parts: string[] = [];
  for (const item of items) {
    if (item === null || item === undefined || item === false) {
      continue;
    }
    if (typeof item === 'string' || typeof item === 'number') {
      parts.push(String(item));
      continue;
    }
    if (Array.isArray(item)) {
      parts.push(stringifyCssList(item, kind));
      continue;
    }
    const entries: Array<[unknown, unknown]> =
      item instanceof Map ? [...item.entries()] : Object.entries(item as object);
    if (kind === 'style') {
      for (const [key, value] of entries) {
        if (typeof key === 'number' || /^\d+$/.test(String(key))) {
          parts.push(stringifyCssList(value, kind));
        } else if (value !== null && value !== undefined && value !== false && value !== '') {
          parts.push(`${key}: ${String(value)}`);
        }
      }
      continue;
    }
    for (const [key, gate] of entries) {
      if (typeof key === 'number' || /^\d+$/.test(String(key))) {
        parts.push(stringifyCssList(gate, kind));
      } else if (gate) {
        parts.push(String(key));
      }
    }
  }
  if (kind === 'style') {
    return parts
      .flatMap((p) => p.split(';'))
      .map((p) => p.trim())
      .filter(Boolean)
      .join('; ');
  }
  return parts.join(' ');
}

/** kebab-case -> camelCase mapping helper shared with the engine. */
export function camelKey(name: string): string {
  return camel(name);
}
