/**
 * JsonApiResource tests
 *
 * The JSON:API half of the resource layer: compliant resource objects,
 * relationship identifiers and included resources driven by ?include,
 * sparse fieldsets, depth limits, pagination links/meta, error paths and
 * the application/vnd.api+json content type.
 */

import { ServerResponse } from 'http';
import { IncomingMessage } from 'http';
import { Socket } from 'net';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { EnsembleCollection } from '@/Database/Ensemble/EnsembleCollection';
import { AnonymousResourceCollection as JsonApiAnonymousCollection } from '@/Http/Resources/JsonApi/AnonymousResourceCollection';
import { JsonApiNotAcceptableException } from '@/Http/Resources/JsonApi/Exceptions/JsonApiNotAcceptableException';
import { JsonApiQueryException } from '@/Http/Resources/JsonApi/Exceptions/JsonApiQueryException';
import { ResourceIdentificationException } from '@/Http/Resources/JsonApi/Exceptions/ResourceIdentificationException';
import { JsonApiRequest } from '@/Http/Resources/JsonApi/JsonApiRequest';
import { JsonApiResource } from '@/Http/Resources/JsonApi/JsonApiResource';
import { RelationResolver } from '@/Http/Resources/JsonApi/RelationResolver';
import { JSON_API_MEDIA_TYPE } from '@/Http/Resources/JsonApi/types';
import { JsonResource, MISSING_VALUE } from '@/Http/Resources/JsonResource';
import { Cursor } from '@/Pagination/Cursor';
import { CursorPaginator } from '@/Pagination/CursorPaginator';
import { LengthAwarePaginator } from '@/Pagination/LengthAwarePaginator';
import { Paginator } from '@/Pagination/Paginator';
import { Response } from '@/Routing/Response';

// ---------------------------------------------------------------------------
// Fixtures: models shaped through relations entirely in memory - no queries
// ---------------------------------------------------------------------------

class User extends Ensemble {
  static fillable: string[] = ['name'];

  getTable(): string {
    return 'users';
  }
}

class Comment extends Ensemble {
  static fillable: string[] = ['body'];

  getTable(): string {
    return 'comments';
  }
}

class Post extends Ensemble {
  static fillable: string[] = ['title', 'body'];

  getTable(): string {
    return 'posts';
  }
}

// Classes the relationship resolvers reference; declared before use by hoisting.
class UserResource extends JsonApiResource {
  toType(): string {
    return 'users';
  }

  toAttributes(): Record<string, any> {
    return { name: this.resource.getAttribute('name') };
  }

  toRelationships(): Record<string, any> {
    return { comments: CommentResource };
  }
}

class CommentResource extends JsonApiResource {
  // no toType()/toId(): the type derives from the class name and the id
  // from the model key
  toAttributes(): Record<string, any> {
    return { body: this.resource.getAttribute('body') };
  }

  toRelationships(): Record<string, any> {
    return { author: UserResource };
  }
}

class PostResource extends JsonApiResource {
  toType(): string {
    return 'posts';
  }

  toId(): any {
    return this.resource.getKey();
  }

  toAttributes(): Record<string, any> {
    return {
      title: this.resource.getAttribute('title'),
      body: this.resource.getAttribute('body'),
    };
  }

  toRelationships(): Record<string, any> {
    return { author: UserResource, comments: CommentResource };
  }
}

function user(id: string | number, name: string): User {
  return new User({ id, name }, true);
}

function comment(id: string | number, body: string): Comment {
  return new Comment({ id, body }, true);
}

function post(id: string | number, overrides: { author?: User; comments?: Comment[] } = {}): Post {
  const model = new Post({ id, title: `Post ${id}`, body: `Body ${id}` }, true);

  if (overrides.author !== undefined) {
    model.setRelation('author', overrides.author);
  }

  if (overrides.comments !== undefined) {
    model.setRelation('comments', overrides.comments);
  }

  return model;
}

function request(query: Record<string, any>, headers: Record<string, string> = {}): JsonApiRequest {
  return new JsonApiRequest(query, headers);
}

afterEach(() => {
  JsonApiResource.flushState();
});

describe('JsonApiResource single documents', () => {
  it('renders a resource object with type, id and attributes', () => {
    const document = new PostResource(post(1)).toJSONPayload();

    expect(document.data).toEqual({
      type: 'posts',
      id: '1',
      attributes: { title: 'Post 1', body: 'Body 1' },
    });
  });

  it('keeps the primary data under data and reports the document shape', () => {
    const payload = new PostResource(post(1)).toJSONPayload();

    expect(Object.keys(payload)).toEqual(['data']);
    expect(payload).not.toHaveProperty('included');
  });

  it('derives the type from the class name and the id from the model key', () => {
    const document = new CommentResource(comment(4, 'Nice')).toJSONPayload();

    expect(document.data).toEqual({ type: 'comments', id: '4', attributes: { body: 'Nice' } });
  });

  it('derives the type from the wrapped model when using the bare resource', () => {
    const document = new JsonApiResource(post(2)).toJSONPayload();

    expect((document.data as any).type).toBe('posts');
    expect((document.data as any).id).toBe('2');
  });

  it('drops loaded relations from attributes and renders them only as identifiers', () => {
    const loaded = post(1, { author: user(7, 'Ada') });

    const document = new PostResource(loaded).toJSONPayload(request({}));
    const data: any = document.data;

    expect(data.attributes).toEqual({ title: 'Post 1', body: 'Body 1' });
    expect(data).not.toHaveProperty('relationships');
  });

  it('renders declared links and meta members', () => {
    class LinkedPostResource extends PostResource {
      toLinks(): Record<string, any> {
        return { self: '/posts/1' };
      }

      toMeta(): Record<string, any> {
        return { views: 12 };
      }
    }

    const data: any = new LinkedPostResource(post(1)).toJSONPayload().data;

    expect(data.links).toEqual({ self: '/posts/1' });
    expect(data.meta).toEqual({ views: 12 });
  });

  it('serialises through toJSON as the same document', () => {
    const embedded = JSON.parse(JSON.stringify({ root: new PostResource(post(1)) }));

    expect(embedded.root.data).toEqual({
      type: 'posts',
      id: '1',
      attributes: { title: 'Post 1', body: 'Body 1' },
    });
  });

  it('refuses to move away from the fixed data member', () => {
    expect(() => PostResource.withoutWrapping()).toThrow(/not allowed/i);
    expect(() => new PostResource(post(1)).withoutWrapping()).toThrow(/not allowed/i);
  });
});

describe('JsonApiResource relationships and includes', () => {
  it('renders relationship identifiers only when the request includes them', () => {
    const loaded = post(1, { author: user(7, 'Ada') });

    const without: any = new PostResource(loaded).toJSONPayload(request({})).data;
    expect(without).not.toHaveProperty('relationships');

    const document = new PostResource(loaded).toJSONPayload(request({ include: 'author' }));
    const data: any = document.data;

    expect(data.relationships).toEqual({ author: { data: { type: 'users', id: '7' } } });
    expect(document.included).toEqual([{ type: 'users', id: '7', attributes: { name: 'Ada' } }]);
  });

  it('renders to-many relationships as identifier lists', () => {
    const loaded = post(1, { comments: [comment(3, 'First'), comment(4, 'Second')] });

    const document = new PostResource(loaded).toJSONPayload(request({ include: 'comments' }));
    const data: any = document.data;

    expect(data.relationships.comments.data).toEqual([
      { type: 'comments', id: '3' },
      { type: 'comments', id: '4' },
    ]);
    expect(document.included).toHaveLength(2);
  });

  it('renders an empty collection relationship and a null to-one value', () => {
    const empty = post(1, { comments: [] });
    const orphan = post(2, { author: null as any });

    const withEmpty: any = new PostResource(empty).toJSONPayload(request({ include: 'comments' }));
    expect((withEmpty.data as any).relationships).toEqual({ comments: { data: [] } });
    expect(withEmpty).not.toHaveProperty('included');

    const withNull: any = new PostResource(orphan).toJSONPayload(request({ include: 'author' }));
    expect((withNull.data as any).relationships).toEqual({ author: { data: null } });
  });

  it('includes nested paths and renders loaded relations on included resources', () => {
    const ada = user(7, 'Ada');
    const nice = comment(3, 'Nice');
    ada.setRelation('comments', [nice]);

    const document = new PostResource(post(1, { author: ada })).toJSONPayload(request({ include: 'author.comments' }));

    expect(document.included).toEqual([
      {
        type: 'users',
        id: '7',
        attributes: { name: 'Ada' },
        relationships: { comments: { data: [{ type: 'comments', id: '3' }] } },
      },
      { type: 'comments', id: '3', attributes: { body: 'Nice' } },
    ]);
  });

  it('includes shared resources once, even across a collection', () => {
    const ada = user(7, 'Ada');
    const posts = [post(1, { author: ada }), post(2, { author: ada })];

    const collection: any = PostResource.collection(posts).toJSONPayload(request({ include: 'author' }));

    expect(collection.included).toEqual([{ type: 'users', id: '7', attributes: { name: 'Ada' } }]);
    expect(collection.data.map((item: any) => item.relationships.author.data)).toEqual([
      { type: 'users', id: '7' },
      { type: 'users', id: '7' },
    ]);
  });

  it('stops at a resource already included rather than looping through cycles', () => {
    const ada = user(7, 'Ada');
    const nice = comment(3, 'Nice');
    ada.setRelation('comments', [nice]);
    nice.setRelation('author', ada);

    const document = new PostResource(post(1, { author: ada })).toJSONPayload(
      request({ include: 'author.comments.author' })
    );

    const types = (document.included ?? []).map((included) => `${included.type}:${included.id}`);

    expect(types).toEqual(['users:7', 'comments:3']);
  });

  it('never renders unloaded relations and never queries for them', () => {
    const model = post(1);

    // The author relation was not loaded: the document simply omits it.
    const document = new PostResource(model).toJSONPayload(request({ include: 'author' }));
    const data: any = document.data;

    expect(data).not.toHaveProperty('relationships');
    expect(document).not.toHaveProperty('included');
  });

  it('respects the maximum relationship depth', () => {
    const c1 = comment(1, 'C1');
    const ada = user(7, 'Ada');
    const c2 = comment(2, 'C2');
    c1.setRelation('author', ada);
    ada.setRelation('comments', [c2]);

    const model = post(10, { comments: [c1] });
    const api = request({ include: 'comments.author.comments' });

    const deep: any = new PostResource(model).toJSONPayload(api);
    expect((deep.included ?? []).map((item: any) => `${item.type}:${item.id}`)).toEqual([
      'comments:1',
      'users:7',
      'comments:2',
    ]);

    JsonApiResource.maxRelationshipDepth(2);

    const shallow: any = new PostResource(model).toJSONPayload(request({ include: 'comments.author.comments' }));

    expect((shallow.data as any).relationships.comments.data).toEqual([{ type: 'comments', id: '1' }]);
    expect((shallow.included ?? []).map((item: any) => `${item.type}:${item.id}`)).toEqual(['comments:1', 'users:7']);
    expect(shallow.included.find((item: any) => item.id === '7').relationships).toBeUndefined();
  });

  it('accepts RelationResolver instances and resolver callbacks as declarations', () => {
    class CallbackPostResource extends JsonApiResource {
      toType(): string {
        return 'posts';
      }

      toAttributes(): Record<string, any> {
        return { title: this.resource.getAttribute('title') };
      }

      toRelationships(): Record<string, any> {
        return {
          writer: (resource: any) => resource.getRelation('author'),
          tagger: new RelationResolver('author', UserResource),
        };
      }
    }

    const document = new CallbackPostResource(post(1, { author: user(7, 'Ada') })).toJSONPayload(
      request({ include: 'writer,tagger' })
    );
    const data: any = document.data;

    expect(data.relationships).toEqual({
      writer: { data: { type: 'users', id: '7' } },
      tagger: { data: { type: 'users', id: '7' } },
    });
    expect(document.included).toHaveLength(1);
  });

  it('omits relationships whose resolver returns MISSING_VALUE', () => {
    class SecretivePostResource extends PostResource {
      toRelationships(): Record<string, any> {
        return { author: () => MISSING_VALUE };
      }
    }

    const document = new SecretivePostResource(post(1, { author: user(7, 'Ada') })).toJSONPayload(
      request({ include: 'author' })
    );

    expect(document.data).not.toHaveProperty('relationships');
  });

  it('ignores request parsing when told to respect the query string no longer', () => {
    const loaded = post(1, { author: user(7, 'Ada') });

    const document = new PostResource(loaded)
      .ignoreFieldsAndIncludesInQueryString()
      .toJSONPayload(request({ include: 'anything', fields: { posts: 'nothing' } }));
    const data: any = document.data;

    // loaded relations render without a requested include...
    expect(data.relationships).toEqual({ author: { data: { type: 'users', id: '7' } } });
    // ...and fieldsets no longer trim the attributes
    expect(data.attributes).toEqual({ title: 'Post 1', body: 'Body 1' });
  });
});

describe('JsonApiResource sparse fieldsets', () => {
  it('limits primary attributes without breaking identifiers', () => {
    const loaded = post(1, { author: user(7, 'Ada') });

    const document = new PostResource(loaded).toJSONPayload(request({ include: 'author', fields: { posts: 'title' } }));
    const data: any = document.data;

    expect(data.attributes).toEqual({ title: 'Post 1' });
    expect(data.type).toBe('posts');
    expect(data.id).toBe('1');
    expect(data.relationships.author).toEqual({ data: { type: 'users', id: '7' } });
  });

  it('limits included resources through their own fieldset', () => {
    const loaded = post(1, { author: user(7, 'Ada') });

    const document = new PostResource(loaded).toJSONPayload(
      request({ include: 'author', 'fields[posts]': 'title', 'fields[users]': 'name' })
    );
    const included: any = (document.included ?? [])[0];

    expect(document.data).toMatchObject({ attributes: { title: 'Post 1' } });
    expect(included.attributes).toEqual({ name: 'Ada' });
  });

  it('strips every attribute for an empty fieldset', () => {
    const document = new PostResource(post(1)).toJSONPayload(request({ 'fields[posts]': '' }));

    expect(document.data).toEqual({ type: 'posts', id: '1' });
  });

  it('rejects a fieldset type the document never renders', () => {
    expect(() => new PostResource(post(1)).toJSONPayload(request({ 'fields[media]': 'name' }))).toThrow(
      JsonApiQueryException
    );

    expect(() => new PostResource(post(1)).toJSONPayload(request({ 'fields[media]': 'name' }))).toThrow(/media/);
  });
});

describe('JsonApiResource query validation and sort', () => {
  it('rejects unknown top-level include paths with the declared set', () => {
    expect(() => new PostResource(post(1)).toJSONPayload(request({ include: 'bogus' }))).toThrow(JsonApiQueryException);

    try {
      new PostResource(post(1)).toJSONPayload(request({ include: 'bogus' }));
    } catch (error) {
      expect((error as JsonApiQueryException).status).toBe(400);
      expect((error as Error).message).toContain('author, comments');
    }
  });

  it('rejects unknown nested include paths at the right level', () => {
    const loaded = post(1, { author: user(7, 'Ada') });

    expect(() => new PostResource(loaded).toJSONPayload(request({ include: 'author.bogus' }))).toThrow(
      /include path \[bogus\] is not supported by resource type \[users\]/
    );
  });

  it('rejects sort unless the resource opts in', () => {
    expect(() => new PostResource(post(1)).toJSONPayload(request({ sort: '-title' }))).toThrow(
      /does not support sorting/
    );
  });

  it('validates sorted fields once the resource opts in', () => {
    class SortablePostResource extends PostResource {
      protected sortableFields: string[] = ['title', 'created_at'];
    }

    const sorted = new SortablePostResource(post(1));

    expect(sorted.sort(request({ sort: '-title,created_at' }))).toEqual([
      { field: 'title', direction: 'desc' },
      { field: 'created_at', direction: 'asc' },
    ]);

    expect(() => sorted.sort(request({ sort: 'secret' }))).toThrow(/sort field \[secret\]/);
    expect(() => new SortablePostResource(post(1)).toJSONPayload(request({ sort: 'secret' }))).toThrow(
      JsonApiQueryException
    );
    expect(() => new SortablePostResource(post(1)).toJSONPayload(request({ sort: '-title' }))).not.toThrow();
  });
});

describe('JsonApiResource identification errors', () => {
  it('raises an actionable error when no id can be determined', () => {
    class TagResource extends JsonApiResource {
      toType(): string {
        return 'tags';
      }
    }

    expect(() => new TagResource({ title: 'no key here' }).toJSONPayload()).toThrow(ResourceIdentificationException);
    expect(() => new TagResource({ title: 'no key here' }).toJSONPayload()).toThrow(/resource object ID/);
  });

  it('raises an actionable error when no type can be determined', () => {
    expect(() => new JsonApiResource(5).toJSONPayload()).toThrow(/resource object type/);
  });

  it('points included resources at the offending relationship', () => {
    const keyless = { id: undefined, name: 'ghost' };
    const model = post(1);
    model.setRelation('author', keyless);

    expect(() => new PostResource(model).toJSONPayload(request({ include: 'author' }))).toThrow(
      ResourceIdentificationException
    );
  });
});

describe('JsonApiResource documents, links and meta', () => {
  it('merges configured version, extensions and profiles into the jsonapi member', () => {
    JsonApiResource.configure({
      version: '1.4',
      ext: ['sort'],
      profile: ['https://example.com/v'],
      meta: { docs: 'https://x' },
    });

    const document = new PostResource(post(1)).toJSONPayload();

    expect(document.jsonapi).toEqual({ version: '1.4', ext: ['sort'], profile: ['https://example.com/v'] });
    expect(document.meta).toEqual({ docs: 'https://x' });
  });

  it('leaves the jsonapi member out when nothing is configured', () => {
    expect(new PostResource(post(1)).toJSONPayload()).not.toHaveProperty('jsonapi');
  });

  it('merges with()/additional() data into the top-level meta', () => {
    const document = new PostResource(post(1)).with({ trace: 'abc' }).additional({ env: 'test' }).toJSONPayload();

    expect(document.meta).toEqual({ trace: 'abc', env: 'test' });
  });

  it('renders resource-level document links via the document hooks', () => {
    class LinkedResource extends PostResource {
      toDocumentLinks(): Record<string, any> {
        return { self: '/posts/1' };
      }

      toDocumentMeta(): Record<string, any> {
        return { generated: 'now' };
      }
    }

    const document = new LinkedResource(post(1)).toJSONPayload();

    expect(document.links).toEqual({ self: '/posts/1' });
    expect(document.meta).toEqual({ generated: 'now' });
  });

  it('resolve() hands back the data member only', () => {
    expect(new PostResource(post(1)).resolve()).toEqual({
      data: { type: 'posts', id: '1', attributes: { title: 'Post 1', body: 'Body 1' } },
    });
  });
});

describe('JsonApi collection documents', () => {
  it('maps every item to a resource object', () => {
    const document = PostResource.collection([post(1), post(2)]).toJSONPayload(request({})) as any;

    expect(document.data).toEqual([
      { type: 'posts', id: '1', attributes: { title: 'Post 1', body: 'Body 1' } },
      { type: 'posts', id: '2', attributes: { title: 'Post 2', body: 'Body 2' } },
    ]);
  });

  it('accepts model collections and arrays of raw items alike', () => {
    const fromModels = PostResource.collection(new EnsembleCollection([post(1)])) as any;

    expect(fromModels.toJSONPayload(request({})).data).toHaveLength(1);
    expect(fromModels.toJSONPayload(request({})).data[0].id).toBe('1');
  });

  it('returns an anonymous JsonApi collection from PostResource.collection()', () => {
    const collection = PostResource.collection([post(1)]);

    expect(collection).toBeInstanceOf(JsonApiAnonymousCollection);
    expect((collection as any).toJSONPayload(request({}))).toHaveProperty('data');
  });

  it('adds length-aware pagination links and meta in JSON:API form', () => {
    const paginator = new LengthAwarePaginator([post(1), post(2)], 10, 2, 2, { path: '/posts' });

    const document: any = PostResource.collection(paginator).toJSONPayload(request({}));

    expect(document.links).toEqual({
      self: '/posts?page=2',
      first: '/posts?page=1',
      prev: '/posts?page=1',
      next: '/posts?page=3',
      last: '/posts?page=5',
    });
    expect(document.meta).toEqual({
      current_page: 2,
      from: 3,
      to: 4,
      per_page: 2,
      last_page: 5,
      total: 10,
    });
  });

  it('adds cursor pagination links and meta in JSON:API form', () => {
    const cursor = new Cursor({ id: 2 }, { id: 'asc' });
    const paginator = new CursorPaginator([post(1), post(2)], 2, cursor, {
      path: '/posts',
      index: { id: 'asc' },
      hasMore: true,
      hasPrevious: true,
    });

    const document: any = PostResource.collection(paginator).toJSONPayload(request({}));

    expect(document.links).toEqual(paginator.links());
    expect(document.meta).toMatchObject({
      next_cursor: paginator.nextCursor()?.toEncoded(),
      prev_cursor: paginator.previousCursor()?.toEncoded(),
      path: '/posts',
      per_page: 2,
    });
  });

  it('gives simple paginators links without a last page', () => {
    const paginator = new Paginator([post(1), post(2), post(3)], 2, 1, { path: '/posts' });

    const document: any = PostResource.collection(paginator).toJSONPayload(request({}));

    expect(document.links.next).toBe('/posts?page=2');
    expect(document.links).not.toHaveProperty('last');
    expect(document.meta).toEqual({ current_page: 1, from: 1, to: 2, per_page: 2 });
  });

  it('collects includes from every item through one traversal', () => {
    const ada = user(7, 'Ada');
    const bob = user(8, 'Bob');

    const document: any = PostResource.collection([post(1, { author: ada }), post(2, { author: bob })]).toJSONPayload(
      request({ include: 'author' })
    );

    expect(document.included).toHaveLength(2);
    expect(document.included.map((item: any) => item.id)).toEqual(['7', '8']);
  });

  it('honours a declared collection subclass via static collects', () => {
    class PostCollection extends JsonApiAnonymousCollection {
      protected static collects = PostResource;
    }

    const document = new PostCollection([post(1)]).toJSONPayload(request({})) as any;

    expect(document.data).toEqual([{ type: 'posts', id: '1', attributes: { title: 'Post 1', body: 'Body 1' } }]);
  });
});

describe('JSON:API responses', () => {
  it('responds with the JSON:API media type', () => {
    const response = new PostResource(post(1, { author: user(7, 'Ada') })).response(request({ include: 'author' }));

    expect(response.headers['Content-Type']).toBe(JSON_API_MEDIA_TYPE);
    expect(response.data.data.relationships).toBeDefined();
  });

  it('keeps the media type onto the transport when written', async () => {
    const res = new ServerResponse(new IncomingMessage(new Socket()));
    res.setHeader = vi.fn() as any;
    res.end = vi.fn() as any;

    await new PostResource(post(1)).response(request({})).sendTo(new Response(res));

    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', JSON_API_MEDIA_TYPE);
  });

  it('leaves plain JsonResource responses on application/json', () => {
    class PlainResource extends JsonResource {
      toArray(): Record<string, any> {
        return { id: this.resource.getKey() };
      }
    }

    expect(new PlainResource(post(1)).response().headers['Content-Type']).toBe('application/json');
  });

  it('rejects requests that cannot accept the JSON:API media type', () => {
    expect(() => new PostResource(post(1)).toJSONPayload(request({}, { accept: 'text/html' }))).toThrow(
      JsonApiNotAcceptableException
    );

    try {
      new PostResource(post(1)).response(request({}, { accept: 'text/csv' }));
    } catch (error) {
      expect((error as JsonApiNotAcceptableException).status).toBe(406);
    }
  });

  it('accepts wildcards and the JSON family in the Accept header', () => {
    expect(() => new PostResource(post(1)).toJSONPayload(request({}, { accept: '*/*' }))).not.toThrow();
    expect(() =>
      new PostResource(post(1)).toJSONPayload(request({}, { accept: 'application/vnd.api+json' }))
    ).not.toThrow();
    expect(() =>
      new PostResource(post(1)).toJSONPayload(request({}, { accept: 'application/json;q=0.9,*/*;q=0.8' }))
    ).not.toThrow();
    expect(() => new PostResource(post(1)).toJSONPayload(request({}, {}))).not.toThrow();
  });
});
