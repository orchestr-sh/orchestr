import { Type } from './Type';

/**
 * anyOf composition schema (Laravel: Illuminate\JsonSchema\Types\AnyOfType).
 */
export class AnyOfType extends Type {
  constructor(schemas: Array<Type>) {
    super();

    for (const [index, schema] of schemas.entries()) {
      this.assertType(schema, `anyOf schema [${index}]`);
    }

    this.setKeyword('schemas', [...schemas]);
  }

  /**
   * Get the anyOf schemas.
   */
  getSchemas(): Array<Type> {
    return [...((this.keywords.schemas ?? []) as Array<Type>)];
  }

  /**
   * anyOf compositions carry no `type` keyword of their own; the Serializer
   * emits the branch list under `anyOf` instead.
   */
  schemaType(): null {
    return null;
  }
}
