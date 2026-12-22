/**
 * Http Resources - JSON:API
 *
 * Laravel 13's JSON:API resource layer: `JsonApiResource` renders compliant
 * resource objects (`type`/`id`/`attributes`/`relationships`/`links`/`meta`),
 * `AnonymousResourceCollection` is what `SomeResource.collection($items)`
 * hands back (pagination included), `JsonApiRequest` parses `include`,
 * `fields[type]` and `sort`, and `RelationResolver` reaches related models
 * without ever lazy-loading.
 */

export { JsonApiResource, registerJsonApiCollectionFactory } from './JsonApiResource';
export type { JsonApiCollectionFactory } from './JsonApiResource';
export { AnonymousResourceCollection } from './AnonymousResourceCollection';
export { JsonApiRequest } from './JsonApiRequest';
export { RelationResolver, UNLOADED_RELATION } from './RelationResolver';
export { ResourceIdentificationException } from './Exceptions/ResourceIdentificationException';
export { JsonApiQueryException } from './Exceptions/JsonApiQueryException';
export { JsonApiNotAcceptableException } from './Exceptions/JsonApiNotAcceptableException';
export { isModelResource, typeForModel, typeForResourceClass } from './Identification';
export {
  assembleDocument,
  buildJsonApiDocument,
  dedupeIncluded,
  documentTypes,
  negotiateJsonApiRequest,
  traverseIncluded,
  validateFieldsets,
  validateSort,
} from './document';
export type { IncludedEntry, JsonApiDocumentSource } from './document';
export {
  configureJsonApi,
  getMaxRelationshipDepth,
  jsonApiObject,
  jsonApiTopLevelMeta,
  resetJsonApiConfiguration,
  setMaxRelationshipDepth,
} from './configuration';
export { JSON_API_MEDIA_TYPE } from './types';
export type {
  JsonApiConfiguration,
  JsonApiDocument,
  JsonApiObject,
  JsonApiResourceClass,
  RelationshipData,
  RelationshipDeclaration,
  RelationshipDeclarations,
  RelationshipObject,
  RelationshipResolverCallback,
  ResourceIdentifier,
  ResourceObject,
  SortField,
} from './types';
