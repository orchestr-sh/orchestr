import { JsonSchemaException } from './Exceptions/JsonSchemaException';
import { MAX_NODES } from './support';
import { Type } from './Types/Type';

/**
 * Keyword bags are shared with the base type; these keys describe the
 * type's own flags/nesting rather than JSON Schema keywords and are either
 * dropped (Laravel's `$ignore = ['required', 'nullable']`) or transformed
 * below.
 */
const IGNORED_KEYS = new Set(['required', 'nullable']);

interface SerializeState {
  nodes: number;
  seen: Set<Type>;
}

/**
 * Converts a JsonSchema type back into its array form
 * (Laravel: Illuminate\JsonSchema\Serializer).
 *
 * Instead of Laravel's `match ($type::class)` switch the serializer works
 * off the polymorphic Type::schemaType() / Type::attributes() contract, so
 * a new type only has to describe itself (OCP). It keeps Laravel's output
 * shape: `required` lists derived from the property flags, `type` arrays
 * for unions/nullable, and an `anyOf` list for compositions, plus a node
 * budget and a reference guard so (mutually) recursive types fail with an
 * actionable error instead of a stack overflow.
 */
export class Serializer {
  /**
   * Serialize the given type to an array.
   *
   * @throws JsonSchemaException
   */
  static serialize(type: Type): Record<string, unknown> {
    return this.serializeType(type, { nodes: 0, seen: new Set<Type>() });
  }

  /**
   * Serialize one type fragment, recursing through its nested types.
   */
  private static serializeType(type: Type, state: SerializeState): Record<string, unknown> {
    if (state.seen.has(type)) {
      throw new JsonSchemaException('The JSON Schema contains a circular type reference and cannot be serialized.');
    }

    if (++state.nodes > MAX_NODES) {
      throw new JsonSchemaException(
        `The JSON Schema is too large to serialize; it expands beyond [${MAX_NODES}] fragments.`
      );
    }

    state.seen.add(type);

    const raw = type.attributes();
    const attributes: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(raw)) {
      if (IGNORED_KEYS.has(key) || value === null || value === undefined) {
        continue;
      }

      attributes[key] = value;
    }

    const kind = type.schemaType();

    if (kind === null) {
      // anyOf composition: the branch list replaces the internal `schemas`
      // bag, with a `{"type": "null"}` branch appended when nullable
      const schemas = (raw.schemas ?? []) as Array<Type>;
      const branches = schemas.map((schema) => this.serializeType(schema, state));

      if (raw.nullable === true) {
        branches.push({ type: 'null' });
      }

      delete attributes.schemas;
      attributes.anyOf = branches;
    } else {
      let typeValue: unknown = Array.isArray(kind) ? [...kind] : kind;

      if (raw.nullable === true) {
        typeValue = Array.isArray(typeValue) ? [...typeValue, 'null'] : [typeValue, 'null'];
      }

      delete attributes.types;
      attributes.type = typeValue;
    }

    if (attributes.properties !== undefined) {
      const properties = attributes.properties as Record<string, Type>;
      const flags = Object.entries(properties)
        .filter(([, property]) => property.attributes().required === true)
        .map(([name]) => String(name));
      const declared = ((raw.requiredKeys ?? []) as Array<unknown>).map(String);
      const required = [...new Set([...flags, ...declared])];

      if (Object.keys(properties).length === 0) {
        delete attributes.properties;
      } else {
        attributes.properties = Object.fromEntries(
          Object.entries(properties).map(([name, property]) => [name, this.serializeType(property, state)])
        );
      }

      if (required.length > 0) {
        attributes.required = required;
      }
    }

    delete attributes.requiredKeys;

    if (attributes.items instanceof Type) {
      attributes.items = this.serializeType(attributes.items, state);
    }

    state.seen.delete(type);

    return attributes;
  }
}
