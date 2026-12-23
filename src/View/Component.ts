/**
 * Component - base class for class-based Blade components.
 *
 * Subclasses implement `render()` (a view name, inline template source,
 * HtmlString or View) and optionally `data()` / `shouldRender()`. Public
 * fields assigned in the constructor are exposed to the view automatically,
 * like PHP public properties in Laravel, and instances are built through the
 * service container so constructor parameters can be injected by name
 * (`app.make(Alert, { type: 'error' })`).
 *
 * Mirrors Illuminate\View\Component.
 */

import { ComponentAttributeBag } from './ComponentAttributeBag';

/** Structural view of the factory a component can create sub-views with. */
export interface ComponentViewFactory {
  make(name: string, data?: Record<string, unknown>): { render(): Promise<string> };
}

export type ComponentRenderResult =
  | string
  | { toHtml(): string }
  | { render(): string | Promise<string> }
  | ((data: Record<string, unknown>) => ComponentRenderResult | Promise<ComponentRenderResult>);

/** Anything the engine can construct and render as a class component. */
export type ComponentConstructor = new (...args: any[]) => Component;

/** Minimal structural view of the container for component resolution. */
export interface ComponentContainer {
  make<T>(abstract: unknown, parameters?: Record<string, unknown> | unknown[]): T;
}

/** Properties/methods that must never leak into the component's view data. */
const IGNORED = new Set([
  'componentName',
  'attributes',
  'except',
  'viewFactory',
  'data',
  'render',
  'resolveView',
  'shouldRender',
  'withName',
  'withAttributes',
  'withFactory',
  'view',
]);

export abstract class Component {
  /** The alias the component was rendered as (`<x-alert>` -> "alert"). */
  public componentName?: string;

  /** Attributes left over after prop/constructor partitioning. */
  public attributes?: ComponentAttributeBag;

  /** Factory used by `view()`; wired by the engine before rendering. */
  protected viewFactory: ComponentViewFactory | null = null;

  /** Extra property names that should not be exposed to the view. */
  protected except: string[] = [];

  /** The view / view contents that represent the component. */
  abstract render(): ComponentRenderResult | Promise<ComponentRenderResult>;

  /**
   * Resolve a component instance, binding constructor parameters by name
   * from the given data and falling back to the service container - the
   * same order Laravel's Component::resolve uses.
   */
  static resolveWith<T extends Component>(
    ctor: ComponentConstructor,
    data: Record<string, unknown>,
    container?: ComponentContainer | null,
    parameterNames?: string[]
  ): T {
    const names = parameterNames ?? [];
    if (names.length > 0 && names.every((name) => Object.prototype.hasOwnProperty.call(data, name))) {
      return new ctor(...names.map((name) => data[name])) as T;
    }
    if (container) {
      return container.make<T>(ctor, data);
    }
    return new ctor(...names.map((name) => data[name])) as T;
  }

  /** The view (or contents) to render, resolved from `render()`. */
  resolveView(): ComponentRenderResult | Promise<ComponentRenderResult> {
    return this.render();
  }

  /**
   * Data exposed to the component view: public fields plus bound methods,
   * minus the internals in IGNORED and anything listed in `except`.
   */
  data(): Record<string, unknown> {
    this.attributes = this.attributes ?? new ComponentAttributeBag();

    const values: Record<string, unknown> = {};
    for (const key of Object.keys(this)) {
      if (!this.shouldExpose(key)) {
        continue;
      }
      values[key] = (this as Record<string, unknown>)[key];
    }

    const seen = new Set(Object.keys(values));
    const proto = Object.getPrototypeOf(this) as Record<string, unknown> | null;
    if (proto) {
      for (const key of Object.getOwnPropertyNames(proto)) {
        if (key === 'constructor' || seen.has(key) || !this.shouldExpose(key)) {
          continue;
        }
        const member = proto[key];
        if (typeof member === 'function') {
          values[key] = member.bind(this);
        }
      }
    }

    return values;
  }

  /** Set the component alias name. */
  withName(name: string): this {
    this.componentName = name;
    return this;
  }

  /** Set the extra attributes the component exposes via `$attributes`. */
  withAttributes(attributes: Record<string, unknown>): this {
    this.attributes = new ComponentAttributeBag({ ...this.attributes?.getAttributes(), ...attributes });
    return this;
  }

  /** Attach the view factory backing `view()`. */
  withFactory(factory: ComponentViewFactory | null): this {
    this.viewFactory = factory;
    return this;
  }

  /** Make a view instance through the wired factory (Laravel's view()). */
  protected view(name: string, data: Record<string, unknown> = {}): unknown {
    if (!this.viewFactory) {
      throw new Error(`Component ${this.constructor.name} has no view factory wired for view() calls.`);
    }
    return this.viewFactory.make(name, data);
  }

  /** Determine whether the component should render at all. */
  shouldRender(): boolean | Promise<boolean> {
    return true;
  }

  private shouldExpose(name: string): boolean {
    if (name.startsWith('_') || IGNORED.has(name) || this.except.includes(name)) {
      return false;
    }
    return true;
  }
}
