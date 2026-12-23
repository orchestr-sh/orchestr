/**
 * MessageBag - Laravel's validation error container
 * Illuminate\Support\MessageBag
 *
 * Holds field => message-list pairs with Laravel's semantics: keys stay
 * flat (`users.0.email`), `add` de-duplicates the same message under a
 * key while still allowing several different messages per key, insertion
 * order is preserved and `get`/`has`/`first` answer exact keys first and
 * wildcard patterns (`items.*.name`, `*` for generic messages) through
 * `Str.is` matching. Everything that consumes errors - the `@error` view
 * directive, the 422 JSON body, session flashing - reads them from this
 * one place instead of re-implementing formatting (DRY).
 */

import { Str } from './Str';

/**
 * Input accepted by the constructor and by `merge`: a field (or pattern)
 * mapped to one message or a list of messages.
 */
export type MessageBagInput = Record<string, string | string[] | ReadonlyArray<string>>;

/**
 * Write a key the own-property way, so `__proto__` and friends cannot
 * reach the prototype chain (Laravel's plain array-key semantics).
 */
function assignOwn(target: Record<string, string[]>, key: string, value: string[]): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * De-duplicate a message list while keeping first-seen order (PHP's
 * array_unique over an unpacked list).
 */
function unique(list: string[]): string[] {
  return Array.from(new Set(list));
}

/**
 * Wrap one accepted input value into a message list.
 */
function wrapMessages(value: string | string[] | ReadonlyArray<string>): string[] {
  return Array.isArray(value) ? value.map((message) => String(message)) : [String(value)];
}

export class MessageBag {
  /**
   * Raw messages, keyed by field/pattern in insertion order
   * Laravel: MessageBag::$messages
   */
  protected entries: Record<string, string[]> = {};

  /**
   * Default format applied by all()/get()/first() when none is given
   * Laravel: MessageBag::$format
   */
  protected defaultFormat: string = ':message';

  /**
   * Create a new message bag instance
   * Laravel: new MessageBag($messages)
   *
   * Each key's value is wrapped into a list and de-duplicated, mirroring
   * the constructor's `(array) $value` + `array_unique` pass.
   */
  constructor(messages: MessageBagInput = {}) {
    for (const key of Object.keys(messages)) {
      assignOwn(this.entries, key, unique(wrapMessages(messages[key])));
    }
  }

  /**
   * Add a message to the message bag. The same message under the same key
   * is stored once; different messages under one key stack up in
   * insertion order
   * Laravel: MessageBag::add()
   */
  add(key: string, message: string): this {
    if (this.isUnique(key, message)) {
      if (!Object.prototype.hasOwnProperty.call(this.entries, key)) {
        assignOwn(this.entries, key, []);
      }

      this.entries[key].push(message);
    }

    return this;
  }

  /**
   * Add a message only when the given condition holds
   * Laravel: MessageBag::addIf()
   */
  addIf(condition: boolean, key: string, message: string): this {
    return condition ? this.add(key, message) : this;
  }

  /**
   * Determine if a key and message combination is not stored yet
   * Laravel: MessageBag::isUnique()
   */
  protected isUnique(key: string, message: string): boolean {
    if (!Object.prototype.hasOwnProperty.call(this.entries, key)) {
      return true;
    }

    return !this.entries[key].includes(message);
  }

  /**
   * Merge new messages into the bag. Like Laravel's `array_merge_recursive`
   * this appends lists under existing keys (so a message duplicated across
   * merged inputs can appear twice - `add` is the de-duplicating writer)
   * Laravel: MessageBag::merge()
   */
  merge(messages: MessageBag | MessageBagInput): this {
    const incoming = messages instanceof MessageBag ? messages.getMessages() : messages;

    for (const key of Object.keys(incoming)) {
      const value = incoming[key];
      const list = Array.isArray(value) ? (value as string[]) : [String(value)];

      if (Object.prototype.hasOwnProperty.call(this.entries, key)) {
        assignOwn(this.entries, key, [...this.entries[key], ...list]);
      } else {
        assignOwn(this.entries, key, [...list]);
      }
    }

    return this;
  }

  /**
   * Determine if messages exist for all of the given keys. With no key it
   * answers whether the bag holds anything at all; an array (or several
   * arguments) must every have a message
   * Laravel: MessageBag::has()
   */
  has(key?: string | string[] | null, ...rest: Array<string | string[]>): boolean {
    if (this.isEmpty()) {
      return false;
    }

    if (key === undefined || key === null) {
      return this.any();
    }

    const keys = (Array.isArray(key) ? key : [key, ...rest]).flat();

    for (const each of keys) {
      if (this.first(each) === '') {
        return false;
      }
    }

    return true;
  }

  /**
   * Determine if messages exist for any of the given keys
   * Laravel: MessageBag::hasAny()
   */
  hasAny(keys?: string | string[] | null, ...rest: Array<string | string[]>): boolean {
    if (this.isEmpty()) {
      return false;
    }

    const list = (keys === undefined || keys === null ? rest : Array.isArray(keys) ? keys : [keys, ...rest]).flat();

    for (const each of list) {
      if (this.has(each)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Determine if messages are missing for all of the given keys (the
   * negation of hasAny, not of has)
   * Laravel: MessageBag::missing()
   */
  missing(key?: string | string[] | null, ...rest: Array<string | string[]>): boolean {
    return !this.hasAny(key, ...rest);
  }

  /**
   * Get the first message from the message bag for a given key, `''` when
   * none exists. A wildcard key answers the first message of the first
   * matching concrete key
   * Laravel: MessageBag::first()
   */
  first(key?: string | null, format?: string | null): string {
    const messages = key === undefined || key === null ? this.all(format) : this.get(key, format);

    if (Array.isArray(messages)) {
      return messages[0] ?? '';
    }

    for (const inner of Object.values(messages)) {
      return inner[0] ?? '';
    }

    return '';
  }

  /**
   * Get the first message when the condition holds, `''` otherwise - the
   * `first` sibling of addIf, matching Laravel's boolean-first `*If()`
   * convention
   */
  firstIf(condition: boolean, key?: string | null, format?: string | null): string {
    return condition ? this.first(key, format) : '';
  }

  /**
   * Get all of the messages for a given key. An exact key yields its
   * message list; a key containing `*` yields a map of every matching
   * concrete key to its (formatted) messages; an unknown key yields an
   * empty list
   * Laravel: MessageBag::get()
   */
  get(key: string, format?: string | null): string[] | Record<string, string[]> {
    if (Object.prototype.hasOwnProperty.call(this.entries, key)) {
      return this.transform(this.entries[key], this.checkFormat(format), key);
    }

    if (key.includes('*')) {
      return this.getMessagesForWildcardKey(key, format);
    }

    return [];
  }

  /**
   * Get the messages whose keys match a wildcard pattern
   * Laravel: MessageBag::getMessagesForWildcardKey()
   */
  protected getMessagesForWildcardKey(key: string, format?: string | null): Record<string, string[]> {
    const results: Record<string, string[]> = {};

    for (const search of Object.keys(this.entries)) {
      if (Str.is(key, search)) {
        results[search] = this.transform(this.entries[search], this.checkFormat(format), search);
      }
    }

    return results;
  }

  /**
   * Get all of the messages for every key in the bag as one flat list
   * Laravel: MessageBag::all()
   */
  all(format?: string | null): string[] {
    const effective = this.checkFormat(format);
    const all: string[] = [];

    for (const key of Object.keys(this.entries)) {
      all.push(...this.transform(this.entries[key], effective, key));
    }

    return all;
  }

  /**
   * Get all of the messages for every key, de-duplicated
   * Laravel: MessageBag::unique()
   */
  unique(format?: string | null): string[] {
    return unique(this.all(format));
  }

  /**
   * Remove every message stored under a key
   * Laravel: MessageBag::forget()
   */
  forget(key: string): this {
    delete this.entries[key];

    return this;
  }

  /**
   * Format messages by replacing the `:message` and `:key` placeholders:
   * one key's messages when given, otherwise every message in the bag.
   * This is Laravel's protected `transform` exposed as the bag's public
   * formatting primitive, so views and callers share one implementation
   * (DRY)
   * Laravel: MessageBag::transform()
   */
  format(format: string, key?: string | null): string[] {
    if (key === undefined || key === null) {
      return this.all(format);
    }

    const messages = this.get(key, format);

    return Array.isArray(messages) ? messages : Object.values(messages).flat();
  }

  /**
   * Format an array of messages under one key
   * Laravel: MessageBag::transform()
   */
  protected transform(messages: string[], format: string, messageKey: string): string[] {
    if (format === ':message') {
      return [...messages];
    }

    return messages.map((message) => format.split(':message').join(message).split(':key').join(messageKey));
  }

  /**
   * The effective format: the argument when truthy, else the bag default
   * Laravel: MessageBag::checkFormat()
   */
  protected checkFormat(format?: string | null): string {
    return format ? format : this.defaultFormat;
  }

  /**
   * Get the default message format
   * Laravel: MessageBag::getFormat()
   */
  getFormat(): string {
    return this.defaultFormat;
  }

  /**
   * Set the default message format used when none is passed
   * Laravel: MessageBag::setFormat()
   */
  setFormat(format: string = ':message'): this {
    this.defaultFormat = format;

    return this;
  }

  /**
   * Get the keys present in the message bag, in insertion order
   * Laravel: MessageBag::keys()
   */
  keys(): string[] {
    return Object.keys(this.entries);
  }

  /**
   * Get the raw messages in the message bag
   * Laravel: MessageBag::messages()
   */
  messages(): Record<string, string[]> {
    return this.entries;
  }

  /**
   * Get the raw messages in the message bag (alias)
   * Laravel: MessageBag::getMessages()
   */
  getMessages(): Record<string, string[]> {
    return this.messages();
  }

  /**
   * Get the messages for the instance - a bag is its own message provider
   * Laravel: MessageBag::getMessageBag()
   */
  getMessageBag(): MessageBag {
    return this;
  }

  /**
   * Determine if the message bag has no messages
   * Laravel: MessageBag::isEmpty()
   */
  isEmpty(): boolean {
    return !this.any();
  }

  /**
   * Determine if the message bag has messages
   * Laravel: MessageBag::isNotEmpty()
   */
  isNotEmpty(): boolean {
    return this.any();
  }

  /**
   * Determine if the message bag has any messages
   * Laravel: MessageBag::any()
   */
  any(): boolean {
    return this.count() > 0;
  }

  /**
   * Get the number of messages in the bag across all keys
   * Laravel: MessageBag::count()
   */
  count(): number {
    let total = 0;

    for (const key of Object.keys(this.entries)) {
      total += this.entries[key].length;
    }

    return total;
  }

  /**
   * Get the instance as an array of key => message lists - the shape the
   * conventional 422 JSON `errors` object carries
   * Laravel: MessageBag::toArray()
   */
  toArray(): Record<string, string[]> {
    return this.getMessages();
  }

  /**
   * Convert the object into something JSON serializable
   * Laravel: MessageBag::jsonSerialize()
   */
  jsonSerialize(): Record<string, string[]> {
    return this.toArray();
  }

  /**
   * JSON.stringify hook, the JavaScript counterpart of jsonSerialize
   */
  toJSON(): Record<string, string[]> {
    return this.jsonSerialize();
  }

  /**
   * Convert the object to its JSON representation
   * Laravel: MessageBag::toJson()
   */
  toJson(): string {
    return JSON.stringify(this.jsonSerialize());
  }

  /**
   * Convert the message bag to its string representation
   * Laravel: MessageBag::__toString()
   */
  toString(): string {
    return this.toJson();
  }
}
