/**
 * JsonApiRequest tests
 *
 * The parsing half of the JSON:API layer: include paths (comma-separated,
 * array-shaped, and nested), sparse fieldsets in both the bracket and nested
 * shapes, sort parsing, and Accept-header negotiation.
 */

import { describe, it, expect } from 'vitest';
import { JsonApiRequest } from '@/Http/Resources/JsonApi/JsonApiRequest';
import { JsonApiResource } from '@/Http/Resources/JsonApi/JsonApiResource';
import { JSON_API_MEDIA_TYPE } from '@/Http/Resources/JsonApi/types';

describe('JsonApiRequest', () => {
  it('parses the include parameter into relationship paths', () => {
    const api = new JsonApiRequest({ include: ' author , comments.author ,, ' });

    expect(api.includedPaths()).toEqual(['author', 'comments.author']);
    expect(api.sparseIncluded()).toEqual(['author', 'comments']);
    expect(api.sparseIncluded('comments')).toEqual(['author']);
  });

  it('accepts array-shaped include parameters', () => {
    const api = new JsonApiRequest({ include: ['author', 'comments,media'] });

    expect(api.includedPaths()).toEqual(['author', 'comments', 'media']);
  });

  it('returns no include data when the parameter is absent', () => {
    const api = new JsonApiRequest({});

    expect(api.includedPaths()).toEqual([]);
    expect(api.sparseIncluded()).toEqual([]);
    expect(api.sparseIncluded('author')).toEqual([]);
  });

  it('trims nested include paths to the maximum relationship depth', () => {
    const api = new JsonApiRequest({ include: 'a.b.c.d.e.f' });

    expect(api.sparseIncluded('a')).toEqual(['b.c.d.e']);

    JsonApiResource.maxRelationshipDepth(2);

    try {
      expect(new JsonApiRequest({ include: 'a.b.c.d.e.f' }).sparseIncluded('a')).toEqual(['b']);

      JsonApiResource.maxRelationshipDepth(1);

      expect(new JsonApiRequest({ include: 'a.b' }).sparseIncluded('a')).toEqual([]);
    } finally {
      JsonApiResource.maxRelationshipDepth(5);
    }
  });

  it('parses bracket-shaped and nested sparse fieldsets', () => {
    const bracket = new JsonApiRequest({ 'fields[posts]': 'title, author', 'fields[users][]': ['name'] });

    expect(bracket.fieldsetTypes()).toEqual(['posts', 'users']);
    expect(bracket.sparseFields('posts')).toEqual(['title', 'author']);
    expect(bracket.sparseFields('users')).toEqual(['name']);
    expect(bracket.hasSparseFieldset('media')).toBe(false);

    const nested = new JsonApiRequest({ fields: { posts: 'title', users: ['name', 'email'] } });

    expect(nested.sparseFields('posts')).toEqual(['title']);
    expect(nested.sparseFields('users')).toEqual(['name', 'email']);
  });

  it('treats an empty fieldset as present-but-narrowing', () => {
    const api = new JsonApiRequest({ 'fields[posts]': '' });

    expect(api.hasSparseFieldset('posts')).toBe(true);
    expect(api.sparseFields('posts')).toEqual([]);
  });

  it('parses the sort parameter with directions', () => {
    expect(new JsonApiRequest({ sort: '-title,created_at' }).sort()).toEqual([
      { field: 'title', direction: 'desc' },
      { field: 'created_at', direction: 'asc' },
    ]);
    expect(new JsonApiRequest({}).sort()).toBeNull();
    expect(new JsonApiRequest({}).hasSort()).toBe(false);
    expect(new JsonApiRequest({ sort: 'title' }).hasSort()).toBe(true);
  });

  it('reads query parameters off a Request-shaped object', () => {
    const api = JsonApiRequest.createFrom({
      query: { include: 'author' },
      headers: { accept: JSON_API_MEDIA_TYPE },
    });

    expect(api.includedPaths()).toEqual(['author']);
    expect(api.acceptsMediaType(JSON_API_MEDIA_TYPE)).toBe(true);
  });

  it('passes a JsonApiRequest through createFrom untouched', () => {
    const api = new JsonApiRequest({ include: 'author' });

    expect(JsonApiRequest.createFrom(api)).toBe(api);
  });

  it('negotiates the Accept header', () => {
    expect(new JsonApiRequest({}, {}).acceptsMediaType(JSON_API_MEDIA_TYPE)).toBe(true);
    expect(new JsonApiRequest({}, { accept: '*/*' }).acceptsMediaType(JSON_API_MEDIA_TYPE)).toBe(true);
    expect(new JsonApiRequest({}, { accept: 'application/*' }).acceptsMediaType(JSON_API_MEDIA_TYPE)).toBe(true);
    expect(
      new JsonApiRequest({}, { accept: 'application/vnd.api+json;q=0.8' }).acceptsMediaType(JSON_API_MEDIA_TYPE)
    ).toBe(true);
    expect(new JsonApiRequest({}, { accept: 'application/json' }).acceptsMediaType(JSON_API_MEDIA_TYPE)).toBe(true);
    expect(new JsonApiRequest({}, { accept: 'text/html' }).acceptsMediaType(JSON_API_MEDIA_TYPE)).toBe(false);
  });
});
