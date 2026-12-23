/**
 * ViewErrorBag - Laravel's container of named error bags
 * Illuminate\Support\ViewErrorBag
 *
 * The `errors` value a view sees is one of these: several MessageBags
 * indexed by name (`default` plus custom bags a FormRequest can route its
 * failures into via `setErrorBag`). Counting, string conversion and the
 * delegated read API answer against the default bag - Laravel's
 * `Countable`/`__call` behaviour ported as explicit methods - while
 * `getBag(name)` answers an empty bag for unknown names so templates can
 * probe any bag without guarding.
 */

import type { MessageBagInput } from './MessageBag';
import { MessageBag } from './MessageBag';

/**
 * Wire/record shape the bag serializes to and hydrates from: one bag name
 * per key, each holding a MessageBag-style field => messages record.
 */
export type ErrorBags = Record<string, Record<string, string[]>>;

export class ViewErrorBag {
  /**
   * The named bags, in insertion order
   * Laravel: ViewErrorBag::$bags
   */
  protected bags: Record<string, MessageBag> = {};

  /**
   * Hydrate a bag from anything the session (or a caller) may have stored:
   * a ViewErrorBag instance, a MessageBag, a plain `{ field: [messages] }`
   * record (default bag), a `{ name: { field: [messages] } }` map (the
   * serialized form) or nothing at all. Session payloads round-trip through
   * JSON/structured clone depending on the driver, so this is the one place
   * that turns them back into live bags (DRY)
   */
  static from(value: unknown): ViewErrorBag {
    if (value instanceof ViewErrorBag) {
      return value;
    }

    const bag = new ViewErrorBag();

    if (value === null || value === undefined) {
      return bag;
    }

    if (value instanceof MessageBag) {
      return bag.put('default', value);
    }

    if (typeof value !== 'object' || Array.isArray(value)) {
      return bag;
    }

    const record = value as Record<string, any>;

    // A structured-cloned MessageBag keeps its raw `entries` property
    if (isClonedBag(record)) {
      return bag.put('default', new MessageBag(record.entries));
    }

    // A structured-cloned ViewErrorBag keeps its raw `bags` property
    if (Object.prototype.hasOwnProperty.call(record, 'bags') && typeof record.bags === 'object') {
      for (const name of Object.keys(record.bags)) {
        bag.put(name, toMessageBag(record.bags[name]));
      }

      return bag;
    }

    const keys = Object.keys(record);

    // `{ field: [messages] }` is one bag's messages; `{ name: { ... } }`
    // is the named-bag map serialized form
    if (keys.length === 0 || keys.every((key) => Array.isArray(record[key]))) {
      return bag.put('default', new MessageBag(record as MessageBagInput));
    }

    if (keys.every((key) => record[key] !== null && typeof record[key] === 'object')) {
      for (const name of keys) {
        bag.put(name, toMessageBag(record[name]));
      }

      return bag;
    }

    return bag;
  }

  /**
   * Checks if a named MessageBag exists in the bags
   * Laravel: ViewErrorBag::hasBag()
   */
  hasBag(key: string = 'default'): boolean {
    return Object.prototype.hasOwnProperty.call(this.bags, key);
  }

  /**
   * Get a MessageBag instance from the bags; an unknown name answers a new
   * empty bag rather than null
   * Laravel: ViewErrorBag::getBag()
   */
  getBag(key: string): MessageBag {
    return Object.prototype.hasOwnProperty.call(this.bags, key) ? this.bags[key] : new MessageBag();
  }

  /**
   * Get all the bags, keyed by name
   * Laravel: ViewErrorBag::getBags()
   */
  getBags(): Record<string, MessageBag> {
    return this.bags;
  }

  /**
   * Add a MessageBag instance to the bags (a plain record is coerced)
   * Laravel: ViewErrorBag::put()
   */
  put(key: string, bag: MessageBag | MessageBagInput): this {
    Object.defineProperty(this.bags, key, {
      value: toMessageBag(bag),
      enumerable: true,
      writable: true,
      configurable: true,
    });

    return this;
  }

  /**
   * Determine if the default message bag has any messages
   * Laravel: ViewErrorBag::any()
   */
  any(): boolean {
    return this.count() > 0;
  }

  /**
   * Get the number of messages in the default bag
   * Laravel: ViewErrorBag::count()
   */
  count(): number {
    return this.getBag('default').count();
  }

  // -------------------------------------------------------------------------
  // Default-bag delegates - Laravel reaches these through __call; the
  // explicit methods keep the proxy visible to TypeScript callers
  // -------------------------------------------------------------------------

  /**
   * Get all of the messages from the default bag for a given key
   * Laravel: ViewErrorBag::__call('get')
   */
  get(key: string, format?: string | null): string[] | Record<string, string[]> {
    return this.getBag('default').get(key, format);
  }

  /**
   * Get the first message from the default bag for a given key
   * Laravel: ViewErrorBag::__call('first')
   */
  first(key?: string | null, format?: string | null): string {
    return this.getBag('default').first(key, format);
  }

  /**
   * First message from the default bag when the condition holds
   * Laravel: ViewErrorBag::__call('firstIf')
   */
  firstIf(condition: boolean, key?: string | null, format?: string | null): string {
    return this.getBag('default').firstIf(condition, key, format);
  }

  /**
   * Determine if messages exist in the default bag for all given keys
   * Laravel: ViewErrorBag::__call('has')
   */
  has(key?: string | string[] | null, ...rest: Array<string | string[]>): boolean {
    return this.getBag('default').has(key, ...rest);
  }

  /**
   * Determine if messages exist in the default bag for any given key
   * Laravel: ViewErrorBag::__call('hasAny')
   */
  hasAny(keys?: string | string[] | null, ...rest: Array<string | string[]>): boolean {
    return this.getBag('default').hasAny(keys, ...rest);
  }

  /**
   * Determine if messages are missing from the default bag for all keys
   * Laravel: ViewErrorBag::__call('missing')
   */
  missing(key?: string | string[] | null, ...rest: Array<string | string[]>): boolean {
    return this.getBag('default').missing(key, ...rest);
  }

  /**
   * All messages from the default bag as one flat list
   * Laravel: ViewErrorBag::__call('all')
   */
  all(format?: string | null): string[] {
    return this.getBag('default').all(format);
  }

  /**
   * De-duplicated messages from the default bag
   * Laravel: ViewErrorBag::__call('unique')
   */
  unique(format?: string | null): string[] {
    return this.getBag('default').unique(format);
  }

  /**
   * The default bag's message keys in insertion order
   * Laravel: ViewErrorBag::__call('keys')
   */
  keys(): string[] {
    return this.getBag('default').keys();
  }

  /**
   * Add a message to the default bag
   * Laravel: ViewErrorBag::__call('add')
   */
  add(key: string, message: string): this {
    this.getBag('default').add(key, message);

    return this;
  }

  /**
   * Merge messages into the default bag
   * Laravel: ViewErrorBag::__call('merge')
   */
  merge(messages: MessageBag | MessageBagInput): this {
    this.ensureDefault().merge(messages);

    return this;
  }

  /**
   * Remove a key's messages from the default bag
   * Laravel: ViewErrorBag::__call('forget')
   */
  forget(key: string): this {
    if (this.hasBag('default')) {
      this.bags.default.forget(key);
    }

    return this;
  }

  /**
   * Format the default bag's messages with :message/:key placeholders
   * Laravel: ViewErrorBag::__call('format')
   */
  format(format: string, key?: string | null): string[] {
    return this.getBag('default').format(format, key);
  }

  /**
   * The default bag's raw messages
   * Laravel: ViewErrorBag::__call('messages')
   */
  messages(): Record<string, string[]> {
    return this.getBag('default').messages();
  }

  /**
   * The default bag's raw messages (alias)
   * Laravel: ViewErrorBag::__call('getMessages')
   */
  getMessages(): Record<string, string[]> {
    return this.messages();
  }

  /**
   * The default bag as a MessageBag instance
   * Laravel: ViewErrorBag::__call('getMessageBag')
   */
  getMessageBag(): MessageBag {
    return this.getBag('default');
  }

  /**
   * Determine if the default bag has no messages
   * Laravel: ViewErrorBag::__call('isEmpty')
   */
  isEmpty(): boolean {
    return this.getBag('default').isEmpty();
  }

  /**
   * Determine if the default bag has messages
   * Laravel: ViewErrorBag::__call('isNotEmpty')
   */
  isNotEmpty(): boolean {
    return this.getBag('default').isNotEmpty();
  }

  // -------------------------------------------------------------------------
  // Serialization
  // -------------------------------------------------------------------------

  /**
   * The bags as a plain `{ name: { field: [messages] } }` map - the shape
   * session flashing stores so every driver round-trips identically
   */
  toPlain(): ErrorBags {
    const plain: ErrorBags = {};

    for (const name of Object.keys(this.bags)) {
      plain[name] = this.bags[name].getMessages();
    }

    return plain;
  }

  /**
   * Get the instance as an array of named bags
   * Laravel: serialization via __get/Arrayable conventions
   */
  toArray(): ErrorBags {
    return this.toPlain();
  }

  /**
   * Convert the object into something JSON serializable
   * Laravel: JsonSerializable::jsonSerialize()
   */
  jsonSerialize(): ErrorBags {
    return this.toPlain();
  }

  /**
   * JSON.stringify hook, the JavaScript counterpart of jsonSerialize
   */
  toJSON(): ErrorBags {
    return this.jsonSerialize();
  }

  /**
   * Convert the object to its JSON representation
   * Laravel: Jsonable::toJson()
   */
  toJson(): string {
    return JSON.stringify(this.jsonSerialize());
  }

  /**
   * Convert the default bag to its string representation
   * Laravel: ViewErrorBag::__toString()
   */
  toString(): string {
    return this.getBag('default').toJson();
  }

  /**
   * The default bag, created lazily so writers (`add`, `merge`) have a
   * target the way Laravel's getBag-backed __call implicitly has one
   */
  private ensureDefault(): MessageBag {
    if (!this.hasBag('default')) {
      this.bags.default = new MessageBag();
    }

    return this.bags.default;
  }
}

/**
 * True when the value is a plain field => messages record carrying both
 * structured-clone markers of a MessageBag, so a real field named
 * `entries` cannot be mistaken for one
 */
function isClonedBag(value: Record<string, any>): boolean {
  return (
    Object.prototype.hasOwnProperty.call(value, 'entries') &&
    Object.prototype.hasOwnProperty.call(value, 'defaultFormat') &&
    typeof value.entries === 'object' &&
    value.entries !== null
  );
}

/**
 * Coerce a bag-shaped input into a MessageBag instance
 */
function toMessageBag(bag: MessageBag | MessageBagInput | Record<string, any>): MessageBag {
  if (bag instanceof MessageBag) {
    return bag;
  }

  if (typeof bag === 'object' && bag !== null && isClonedBag(bag as Record<string, any>)) {
    return new MessageBag((bag as Record<string, any>).entries);
  }

  return new MessageBag(bag as MessageBagInput);
}
