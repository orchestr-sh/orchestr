/**
 * In-memory DynamoDB client test double for the cache store
 *
 * Implements the convenience-call surface DynamoDBStore uses (GetItem,
 * BatchGetItem, PutItem, UpdateItem, DeleteItem, BatchWriteItem, Scan)
 * against a Map, evaluating exactly the condition and update expressions
 * the store ships - unknown expressions throw, the same "the double mirrors
 * the service" rule FakeRedisClient follows for the Lua lock scripts.
 *
 * Expiration metadata behaves like DynamoDB's TTL: expired items remain in
 * the table (the service sweeps lazily) but every condition check treats
 * them as gone, so the store's client-side isExpired logic is what guards
 * reads. Test hooks: `rejections.<op>` fails the next calls,
 * `unprocessedWrites` hands N items back once like a throttled table would,
 * and `scanPageSize` forces multi-page scans.
 */

import type { DynamoDbAttributeValue, DynamoDbClientLike, DynamoDbItem } from '@/Cache/Stores/DynamoDBStore';

const KNOWN_ADD_CONDITIONS = ['attribute_not_exists(#key) OR #expires_at < :now'];
const KNOWN_UPDATE_CONDITIONS = [
  'attribute_exists(#key) AND #expires_at > :now',
  'attribute_exists(#key) AND #value = :owner AND #expires_at > :now',
];

/** Build an AWS SDK v3-shaped service error */
export function awsError(name: string, message: string): Error {
  return Object.assign(new Error(`${message} ${name}`), { name, $metadata: { httpStatusCode: 400 } });
}

export class FakeDynamoDbClient implements DynamoDbClientLike {
  items: Map<string, DynamoDbItem> = new Map();

  /** Every request per operation, in order */
  requests: Record<string, Array<Record<string, any>>> = {
    getItem: [],
    batchGetItem: [],
    putItem: [],
    updateItem: [],
    deleteItem: [],
    batchWriteItem: [],
    scan: [],
  };

  /** Queued errors per operation (shifted before the real work) */
  rejections: Record<string, Error[]> = {};

  /** Hand this many writes back as UnprocessedItems on the next batch */
  unprocessedWrites: number = 0;

  /** Force multi-page scans */
  scanPageSize: number = Infinity;

  destroyed: boolean = false;

  keyAttribute: string;
  valueAttribute: string;
  expirationAttribute: string;

  constructor(options: { keyAttribute?: string; valueAttribute?: string; expirationAttribute?: string } = {}) {
    this.keyAttribute = options.keyAttribute ?? 'key';
    this.valueAttribute = options.valueAttribute ?? 'value';
    this.expirationAttribute = options.expirationAttribute ?? 'expires_at';
  }

  // --- Operations ---

  async getItem(params: Record<string, any>): Promise<any> {
    this.record('getItem', params);
    this.rejectIfForced('getItem');

    const item = this.items.get(this.keyFrom(params.Key));

    return item ? { Item: this.clone(item) } : {};
  }

  async batchGetItem(params: Record<string, any>): Promise<any> {
    this.record('batchGetItem', params);
    this.rejectIfForced('batchGetItem');

    const requested = params.RequestItems?.[Object.keys(params.RequestItems)[0]] ?? {};
    const keys = (requested.Keys ?? []) as Array<Record<string, DynamoDbAttributeValue>>;

    const found: DynamoDbItem[] = [];

    for (const key of keys) {
      const item = this.items.get(this.keyFrom(key));

      if (item) {
        found.push(this.clone(item));
      }
    }

    return { Responses: { [this.tableOf(params.RequestItems)]: found }, UnprocessedKeys: {} };
  }

  async putItem(params: Record<string, any>): Promise<any> {
    this.record('putItem', params);
    this.rejectIfForced('putItem');

    const item = params.Item as DynamoDbItem;

    if (params.ConditionExpression !== undefined) {
      this.assertKnownCondition(KNOWN_ADD_CONDITIONS, params.ConditionExpression);

      const existing = this.items.get(this.keyOf(item));

      if (existing && !this.isExpired(existing, this.now(params))) {
        throw awsError('ConditionalCheckFailedException', 'The conditional request failed');
      }
    }

    this.items.set(this.keyOf(item), this.clone(item));

    return {};
  }

  async updateItem(params: Record<string, any>): Promise<any> {
    this.record('updateItem', params);
    this.rejectIfForced('updateItem');

    const key = this.keyFrom(params.Key);
    const item = this.items.get(key);

    if (params.ConditionExpression !== undefined) {
      this.assertKnownCondition(KNOWN_UPDATE_CONDITIONS, params.ConditionExpression);

      const now = this.now(params);

      if (!item || this.isExpired(item, now)) {
        throw awsError('ConditionalCheckFailedException', 'The conditional request failed');
      }

      if (params.ConditionExpression.includes('= :owner')) {
        const owner = params.ExpressionAttributeValues?.[':owner'] as DynamoDbAttributeValue | undefined;

        if (!this.attributeEquals(item[this.valueAttribute], owner)) {
          throw awsError('ConditionalCheckFailedException', 'The conditional request failed');
        }
      }
    }

    if (!item) {
      throw awsError('ResourceNotFoundException', 'Requested resource not found');
    }

    const expression = String(params.UpdateExpression);

    if (expression === 'SET #value = #value + :amount' || expression === 'SET #value = #value - :amount') {
      const current = item[this.valueAttribute];
      const amount = params.ExpressionAttributeValues?.[':amount']?.N;

      if (current?.N === undefined || amount === undefined) {
        // The service refuses counter arithmetic on non-numeric payloads.
        throw awsError(
          'ValidationException',
          'One or more parameter values were invalid: The supplied attribute should be of type N, not S'
        );
      }

      const next = expression.includes('+') ? Number(current.N) + Number(amount) : Number(current.N) - Number(amount);
      item[this.valueAttribute] = { N: String(next) };
    } else if (expression === 'SET #expires_at = :expires_at') {
      const expires = params.ExpressionAttributeValues?.[':expires_at'];

      if (expires?.N === undefined) {
        throw awsError('ValidationException', 'One or more parameter values were invalid: expires_at must be numeric');
      }

      item[this.expirationAttribute] = { N: expires.N };
    } else {
      throw new Error(`FakeDynamoDbClient received an unknown UpdateExpression: ${expression}`);
    }

    return params.ReturnValues === 'UPDATED_NEW' ? { Attributes: this.clone(item) } : {};
  }

  async deleteItem(params: Record<string, any>): Promise<any> {
    this.record('deleteItem', params);
    this.rejectIfForced('deleteItem');

    const key = this.keyFrom(params.Key);

    if (params.ConditionExpression === 'attribute_exists(#key)') {
      if (!this.items.has(key)) {
        throw awsError('ConditionalCheckFailedException', 'The conditional request failed');
      }
    } else if (params.ConditionExpression !== undefined) {
      this.assertKnownCondition([], params.ConditionExpression);
    }

    this.items.delete(key);

    return {};
  }

  async batchWriteItem(params: Record<string, any>): Promise<any> {
    this.record('batchWriteItem', params);
    this.rejectIfForced('batchWriteItem');

    const table = this.tableOf(params.RequestItems);
    const requests = (params.RequestItems?.[table] ?? []) as Array<Record<string, any>>;

    const unprocessed: Array<Record<string, any>> = [];
    const applied: Array<Record<string, any>> = [];

    for (const request of requests) {
      if (this.unprocessedWrites > 0) {
        this.unprocessedWrites--;
        unprocessed.push(request);
        continue;
      }

      applied.push(request);
    }

    for (const request of applied) {
      if (request.PutRequest) {
        const item = request.PutRequest.Item as DynamoDbItem;
        this.items.set(this.keyOf(item), this.clone(item));
      } else if (request.DeleteRequest) {
        this.items.delete(this.keyFrom(request.DeleteRequest.Key));
      }
    }

    return { UnprocessedItems: unprocessed.length > 0 ? { [table]: unprocessed } : {} };
  }

  async scan(params: Record<string, any>): Promise<any> {
    this.record('scan', params);
    this.rejectIfForced('scan');

    let entries = Array.from(this.items.entries());

    if (params.FilterExpression === 'begins_with(#key, :prefix)') {
      const prefix = String(params.ExpressionAttributeValues?.[':prefix']?.S ?? '');
      entries = entries.filter(([, item]) => String(item[this.keyAttribute]?.S ?? '').startsWith(prefix));
    } else if (params.FilterExpression !== undefined) {
      throw new Error(`FakeDynamoDbClient received an unknown FilterExpression: ${params.FilterExpression}`);
    }

    const startKey = params.ExclusiveStartKey ? this.keyFrom(params.ExclusiveStartKey) : undefined;
    const startIndex = startKey ? entries.findIndex(([key]) => key === startKey) : 0;
    const page = entries.slice(Math.max(0, startIndex), Math.max(0, startIndex) + this.scanPageSize);
    const hasMore = Math.max(0, startIndex) + page.length < entries.length;

    return {
      Items: page.map(([, item]) => this.clone(item)),
      Count: page.length,
      ...(hasMore && page.length > 0
        ? { LastEvaluatedKey: { [this.keyAttribute]: page[page.length - 1][1][this.keyAttribute] } }
        : {}),
    };
  }

  destroy(): void {
    this.destroyed = true;
  }

  // --- Internals ---

  protected now(params: Record<string, any>): number {
    // Condition comparisons run against the request's :now value so tests
    // driving fake timers stay coherent with the store's clock.
    const provided = Number(params.ExpressionAttributeValues?.[':now']?.N);

    return Number.isFinite(provided) ? provided : Math.floor(Date.now() / 1000);
  }

  protected isExpired(item: DynamoDbItem, now: number): boolean {
    const expires = Number(item[this.expirationAttribute]?.N ?? '');

    return Number.isFinite(expires) && now >= expires;
  }

  protected attributeEquals(a: DynamoDbAttributeValue | undefined, b: DynamoDbAttributeValue | undefined): boolean {
    if (!a || !b) {
      return false;
    }

    return a.S === b.S && a.N === b.N && a.BOOL === b.BOOL;
  }

  protected keyFrom(key: Record<string, DynamoDbAttributeValue> | undefined): string {
    return String(key?.[this.keyAttribute]?.S ?? '');
  }

  /** Partition-key string of a full item (the attribute value, not a Key wrapper) */
  protected keyOf(item: DynamoDbItem): string {
    return String(item[this.keyAttribute]?.S ?? '');
  }

  protected tableOf(requestItems: Record<string, any> | undefined): string {
    return Object.keys(requestItems ?? {})[0] ?? 'cache';
  }

  protected clone(item: DynamoDbItem): DynamoDbItem {
    return JSON.parse(JSON.stringify(item)) as DynamoDbItem;
  }

  protected assertKnownCondition(known: string[], expression: string): void {
    if (!known.includes(expression)) {
      throw new Error(`FakeDynamoDbClient received an unknown ConditionExpression: ${expression}`);
    }
  }

  protected record(operation: string, params: Record<string, any>): void {
    (this.requests[operation] ??= []).push(params);
  }

  protected rejectIfForced(operation: string): void {
    const error = this.rejections[operation]?.shift();

    if (error) {
      throw error;
    }
  }
}
