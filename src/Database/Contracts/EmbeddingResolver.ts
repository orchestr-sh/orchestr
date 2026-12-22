/**
 * Embedding Resolver Contract
 *
 * The bridge between string prompts and the vector query methods
 * (`whereVectorSimilarTo`, `selectVectorDistance`, ...): when a query receives a
 * string where a vector is expected, it asks the container for the implementation
 * bound under `EMBEDDING_RESOLVER_BINDING` to turn the prompt into numbers.
 *
 * The framework deliberately ships no provider. Embedding generation belongs to
 * an AI package (the Laravel equivalent of `Str::of(...)->toEmbeddings()`); an
 * application plugs one in by binding it:
 *
 * ```typescript
 * app.singleton(EMBEDDING_RESOLVER_BINDING, () => new MyOpenAiEmbeddings());
 * ```
 *
 * Implementations may resolve synchronously or asynchronously. A synchronous one
 * lets the query compile immediately; an asynchronous one leaves the query with
 * pending embedding bindings that settle when the query executes (or earlier, via
 * `Builder.resolveVectors()`).
 */

/**
 * The container binding an application registers its resolver under.
 */
export const EMBEDDING_RESOLVER_BINDING = 'embeddings';

/**
 * Turns a text prompt into a numeric embedding.
 */
export interface EmbeddingResolver {
  /**
   * Embed a prompt into a vector of numbers.
   *
   * Returning a promise defers the clause's binding until the query resolves its
   * vectors; the SQL shape never changes, so the prompt itself is never
   * interpolated into a statement either way.
   */
  toEmbedding(text: string): number[] | Promise<number[]>;
}
