/**
 * View - Represents a renderable view with its data.
 *
 * Mirrors Laravel's Illuminate\View\View
 */

import type { ViewEngine } from './Engines/ViewEngine';
import type { ViewFactory } from './ViewFactory';

export class View {
  protected viewPath: string;
  protected viewName: string;
  protected viewData: Record<string, any>;
  protected engine: ViewEngine;
  protected factory: ViewFactory | null;

  constructor(
    engine: ViewEngine,
    name: string,
    path: string,
    data: Record<string, any> = {},
    factory: ViewFactory | null = null
  ) {
    this.engine = engine;
    this.viewName = name;
    this.viewPath = path;
    this.viewData = data;
    this.factory = factory;
  }

  /**
   * Add a piece of data to the view.
   * Laravel: $view->with('key', 'value') or $view->with(['key' => 'value'])
   */
  with(key: string | Record<string, any>, value?: any): this {
    if (typeof key === 'string') {
      this.viewData[key] = value;
    } else {
      Object.assign(this.viewData, key);
    }

    return this;
  }

  /**
   * Render the view to an HTML string. Runs any matching view composers
   * first, like Laravel's View::renderContents.
   */
  async render(): Promise<string> {
    if (this.factory) {
      await this.factory.callComposers(this);
    }
    return this.engine.get(this.viewPath, this.viewData);
  }

  /**
   * Get the name of the view.
   */
  name(): string {
    return this.viewName;
  }

  /**
   * Get the array of view data.
   */
  getData(): Record<string, any> {
    return this.viewData;
  }

  /**
   * Get the path to the view file.
   */
  getPath(): string {
    return this.viewPath;
  }

  /**
   * Alias for render() — allows using the View as an HTML string source.
   */
  async toHtml(): Promise<string> {
    return this.render();
  }

  /**
   * Get the evaluated contents of a single `@fragment` captured while the
   * view rendered.
   * Laravel: $view->fragment('test-fragment')
   */
  async fragment(fragment: string): Promise<string> {
    const { fragments } = await this.renderWithFragments();
    return fragments[fragment] ?? '';
  }

  /**
   * Every `@fragment` captured by a render, keyed by name.
   * Laravel: $view->fragments()
   */
  async fragments(): Promise<Record<string, string>> {
    return (await this.renderWithFragments()).fragments;
  }

  /** Render once and keep the captured fragments around. */
  protected async renderWithFragments(): Promise<{ html: string; fragments: Record<string, string> }> {
    if (this.factory) {
      await this.factory.callComposers(this);
    }
    const engine = this.engine as {
      getWithFragments?(
        path: string,
        data: Record<string, any>
      ): Promise<{ html: string; fragments: Record<string, string> }>;
    };
    if (typeof engine.getWithFragments === 'function') {
      return engine.getWithFragments(this.viewPath, this.viewData);
    }
    return { html: await this.engine.get(this.viewPath, this.viewData), fragments: {} };
  }

  /**
   * Allow string coercion (synchronous) — returns the view name for debugging.
   * For the actual HTML, always await render().
   */
  toString(): string {
    return `[View: ${this.viewName}]`;
  }
}
