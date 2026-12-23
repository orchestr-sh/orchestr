/**
 * AnonymousComponent - the component behind `<x-...>` tags that resolve to a
 * view file (or inline markup) instead of a class.
 *
 * Every attribute is exposed both as a variable and through `$attributes`;
 * `@props` inside the view then peels prop names out of the bag, exactly
 * like Laravel's anonymous Blade components.
 *
 * Mirrors Illuminate\View\AnonymousComponent.
 */

import { Component } from './Component';
import { ComponentAttributeBag } from './ComponentAttributeBag';

export class AnonymousComponent extends Component {
  protected componentView: string;
  protected componentData: Record<string, unknown>;

  constructor(componentView: string, componentData: Record<string, unknown> = {}) {
    super();
    this.componentView = componentView;
    this.componentData = { ...componentData };
  }

  render(): string {
    return this.componentView;
  }

  /** Attributes, data and the bag merged like Laravel's data(). */
  data(): Record<string, unknown> {
    this.attributes = this.attributes ?? new ComponentAttributeBag();

    const spread = this.componentData.attributes;
    return {
      ...(spread instanceof ComponentAttributeBag ? spread.getAttributes() : {}),
      ...this.attributes.getAttributes(),
      ...this.componentData,
      attributes: this.attributes,
    };
  }
}
