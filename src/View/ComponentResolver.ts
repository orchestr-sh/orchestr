/**
 * ComponentResolver - where `<x-...>` names become component definitions.
 *
 * Holds the registration surface Blade exposes through the view layer:
 * class/inline/view aliases (`View.component('alert', Alert)`), package
 * namespaces (`View.componentNamespace('pkg', '/path/views')`) and extra
 * anonymous component directories (`View.anonymousComponentPath(dir)`).
 *
 * Resolution order mirrors ComponentTagCompiler::componentClass: aliases
 * first, then namespaced anonymous views, then the default `components/`
 * directory inside every registered view path (with `index` and
 * last-segment fallbacks).
 *
 * Mirrors Illuminate\View\Compilers\ComponentTagCompiler + the registration
 * half of Illuminate\View\Compilers\Concerns\CompilesComponents.
 */

import { existsSync } from 'fs';
import { join, sep } from 'path';
import type { ComponentConstructor } from './Component';

/** Anything a view factory must provide to locate component views. */
export interface ComponentViewFinder {
  /** Absolute path for a dot view name, or null when it does not exist. */
  findViewOrNull(name: string): string | null;
}

export type ComponentDefinition =
  | { kind: 'class'; ctor: ComponentConstructor }
  | { kind: 'factory'; factory: (data: Record<string, unknown>) => unknown }
  | { kind: 'instance'; instance: unknown }
  | { kind: 'view'; view: string }
  | { kind: 'inline'; source: string; id: string };

/** Heuristic for inline component markup passed to `View.component`. */
export function looksLikeMarkup(value: string): boolean {
  return value.includes('<') || value.includes('{{') || value.includes('{!!') || value.startsWith('@');
}

export class ComponentResolver {
  private aliases = new Map<string, ComponentDefinition>();
  private namespaces = new Map<string, string[]>();
  private anonymousPaths: Array<{ dir: string; prefix: string | null }> = [];

  /**
   * Register a component under an alias. Accepts a Component subclass, an
   * instance, a factory function, a view name, or an inline markup string
   * (Laravel's inline components).
   */
  register(alias: string, target: unknown): void {
    const name = alias.trim();
    if (name === '') {
      throw new Error('View.component requires a non-empty alias.');
    }

    if (typeof target === 'function') {
      const isClassLike = !!target.prototype && Object.getOwnPropertyNames(target.prototype).length > 1;
      if (isClassLike) {
        this.aliases.set(name, { kind: 'class', ctor: target as ComponentConstructor });
      } else {
        this.aliases.set(name, { kind: 'factory', factory: target as (data: Record<string, unknown>) => unknown });
      }
      return;
    }

    if (typeof target === 'string') {
      this.aliases.set(
        name,
        looksLikeMarkup(target) ? { kind: 'inline', source: target, id: name } : { kind: 'view', view: target }
      );
      return;
    }

    if (target && typeof target === 'object') {
      this.aliases.set(name, { kind: 'instance', instance: target });
      return;
    }

    throw new Error(
      `View.component("${name}") needs a component class, instance, factory, view name or markup string.`
    );
  }

  /** Register many aliases at once. */
  registerMany(components: Record<string, unknown> | Array<[string, unknown]>): void {
    const entries = Array.isArray(components) ? components : Object.entries(components);
    for (const [alias, target] of entries) {
      this.register(alias, target);
    }
  }

  forget(alias: string): void {
    this.aliases.delete(alias.trim());
  }

  /** Registered aliases (introspection / tests). */
  listAliases(): string[] {
    return [...this.aliases.keys()];
  }

  /**
   * Map `<x-prefix::name>` to a directory of component views - package /
   * namespaced components. Multiple directories may be registered per
   * prefix; earlier registrations win.
   */
  registerNamespace(prefix: string, directory: string): void {
    const key = prefix.trim();
    const dirs = this.namespaces.get(key) ?? [];
    dirs.unshift(directory);
    this.namespaces.set(key, dirs);
  }

  /** Extra anonymous component directories, optionally under a prefix. */
  registerAnonymousPath(directory: string, prefix: string | null = null): void {
    this.anonymousPaths.unshift({ dir: directory, prefix });
  }

  /** Names whose registration changed - part of the compiled-cache signature. */
  signature(): string {
    const parts: string[] = [];
    for (const [alias, def] of [...this.aliases.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      parts.push(
        def.kind === 'inline'
          ? `i:${alias}:${def.source}`
          : def.kind === 'view'
            ? `v:${alias}:${def.view}`
            : `c:${alias}`
      );
    }
    for (const [prefix, dirs] of [...this.namespaces.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      parts.push(`n:${prefix}:${dirs.join('|')}`);
    }
    for (const entry of this.anonymousPaths) {
      parts.push(`p:${entry.prefix ?? ''}:${entry.dir}`);
    }
    return parts.join(';');
  }

  /**
   * Resolve a component tag name to its definition, or null when nothing
   * matches. `finder` supplies the default `components/` lookup.
   */
  resolve(name: string, finder: ComponentViewFinder | null): ComponentDefinition | null {
    const alias = this.aliases.get(name);
    if (alias) {
      return alias;
    }

    const separator = name.indexOf('::');
    if (separator !== -1) {
      const prefix = name.slice(0, separator);
      const rest = name.slice(separator + 2);
      const namespaced = this.resolveNamespaced(prefix, rest, finder);
      if (namespaced) {
        return namespaced;
      }
      // An alias registered with the full `pkg::name` spelling wins even
      // when the namespace lookup misses; already checked above.
      return null;
    }

    return this.resolveAnonymous(name, finder);
  }

  private resolveNamespaced(
    prefix: string,
    rest: string,
    finder: ComponentViewFinder | null
  ): ComponentDefinition | null {
    const dirs = this.namespaces.get(prefix);
    if (dirs) {
      for (const dir of dirs) {
        const file = this.findFile(dir, rest);
        if (file) {
          return { kind: 'view', view: `file:${file}` };
        }
      }
    }

    // View namespaces registered on the factory (`View.addNamespace`) answer
    // through the finder: `pkg::alert` maps to a `pkg::components.alert`
    // style view when the hint exists.
    if (finder) {
      for (const candidate of this.viewCandidates(`${prefix}::components.${rest}`)) {
        const path = finder.findViewOrNull(candidate);
        if (path) {
          return { kind: 'view', view: candidate };
        }
      }
    }
    return null;
  }

  private resolveAnonymous(name: string, finder: ComponentViewFinder | null): ComponentDefinition | null {
    for (const entry of this.anonymousPaths) {
      if (entry.prefix !== null) {
        continue;
      }
      const file = this.findFile(entry.dir, name);
      if (file) {
        return { kind: 'view', view: `file:${file}` };
      }
    }

    if (!finder) {
      return null;
    }
    for (const candidate of this.viewCandidates(`components.${name}`)) {
      const path = finder.findViewOrNull(candidate);
      if (path) {
        return { kind: 'view', view: candidate };
      }
    }
    return null;
  }

  /** Laravel's anonymous guesses: the name, `<name>.index`, `<a.b>.b`. */
  private viewCandidates(base: string): string[] {
    const last = base.slice(base.lastIndexOf('.') + 1);
    return [base, `${base}.index`, `${base}.${last}`];
  }

  /** Locate `dir/<path>` trying name, `name.index` and `name.lastSegment`. */
  private findFile(dir: string, name: string): string | null {
    const relative = name.replace(/\./g, sep).replace(/\//g, sep);
    if (relative.split(sep).some((segment) => segment === '..' || segment === '')) {
      return null;
    }
    const last = relative.slice(relative.lastIndexOf(sep) + 1);
    const bases = [relative, join(relative, 'index'), join(relative, last)];
    for (const base of bases) {
      for (const ext of ['.html', '.orchestr.html']) {
        const candidate = join(dir, base + ext);
        if (existsSync(candidate)) {
          return candidate;
        }
      }
    }
    return null;
  }
}
