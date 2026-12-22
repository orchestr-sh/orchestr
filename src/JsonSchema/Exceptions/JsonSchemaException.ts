/**
 * JsonSchemaException - raised for malformed or unsupported JSON Schemas.
 *
 * Laravel throws `InvalidArgumentException` (deserialization and rule
 * conversion) and `RuntimeException` (serialization) from
 * `Illuminate\JsonSchema`; TypeScript has no matching SPL classes, so the
 * component funnels every failure through this single named error with the
 * same actionable messages Orchestr users can assert against.
 */
export class JsonSchemaException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JsonSchemaException';
  }
}
