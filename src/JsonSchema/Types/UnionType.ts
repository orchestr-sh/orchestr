import { JsonSchemaException } from '../Exceptions/JsonSchemaException';
import { Type } from './Type';

/**
 * The JSON Schema primitive type names a union may be composed of
 * (Laravel: UnionType::SUPPORTED).
 */
export const UNION_SUPPORTED_TYPES = ['string', 'integer', 'number', 'boolean', 'object', 'array'];

/**
 * Multi-type union schema (Laravel: Illuminate\JsonSchema\Types\UnionType).
 *
 * Models the `type: ["string", "integer"]` form; "null" members collapse
 * into the shared nullable flag, exactly like the PHP implementation.
 */
export class UnionType extends Type {
  constructor(types: Array<unknown>) {
    super();

    let names = types.map(String);

    if (names.includes('null')) {
      this.nullable();
      names = names.filter((name) => name !== 'null');
    }

    for (const name of names) {
      if (!UNION_SUPPORTED_TYPES.includes(name)) {
        throw new JsonSchemaException(`Unsupported JSON Schema type [${name}] in a multi-type union.`);
      }
    }

    if (names.length === 0) {
      throw new JsonSchemaException('A multi-type JSON Schema union requires at least one type.');
    }

    this.setKeyword('types', [...new Set(names)]);
  }

  /**
   * The union's member type names.
   */
  getTypes(): Array<string> {
    return [...((this.keywords.types ?? []) as Array<string>)];
  }

  schemaType(): Array<string> {
    return this.getTypes();
  }
}
