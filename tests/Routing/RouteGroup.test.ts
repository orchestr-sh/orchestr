/**
 * RouteGroup - nested group attribute merging in Laravel's order
 * (port checks for Illuminate\Routing\RouteGroup::merge)
 */

import { describe, it, expect, vi } from 'vitest';
import { mergeGroupAttributes } from '@/Routing/RouteGroup';

const merged = (frames: Parameters<typeof mergeGroupAttributes>[0][]) =>
  frames.reduce<ReturnType<typeof mergeGroupAttributes> | null>((acc, frame) => mergeGroupAttributes(frame, acc), null);

describe('mergeGroupAttributes', () => {
  it('starts from an empty baseline', () => {
    expect(mergeGroupAttributes({}, null)).toMatchObject({
      prefix: '',
      name: '',
      middleware: [],
      excludedMiddleware: [],
      where: {},
    });
  });

  it('concatenates prefixes outer-first', () => {
    const frame = merged([{ prefix: 'api' }, { prefix: 'v1' }, { prefix: '/users/' }]);

    expect(frame!.prefix).toBe('api/v1/users');
  });

  it('joins name segments with dots, tolerating redundant dots', () => {
    expect(merged([{ name: 'admin.' }, { name: 'v2' }])!.name).toBe('admin.v2');
    expect(merged([{ name: 'admin' }, { name: '.v2.' }])!.name).toBe('admin.v2');
    expect(merged([{ as: 'a' }, { name: 'b' }])!.name).toBe('a.b');
  });

  it('lets the innermost domain win, like Laravel unsetting the old one', () => {
    const frame = merged([{ domain: 'outer.test' }, { prefix: 'x' }]);
    expect(frame!.domain).toBe('outer.test');

    expect(merged([{ domain: 'outer.test' }, { domain: 'inner.test' }])!.domain).toBe('inner.test');
  });

  it('lets the innermost controller win', () => {
    class Outer {}
    class Inner {}

    const frame = merged([{ controller: Outer }, { controller: Inner }]);
    expect(frame!.controller).toBe(Inner);

    expect(merged([{ controller: Outer }, { prefix: 'x' }])!.controller).toBe(Outer);
  });

  it('accumulates middleware outer-first and normalizes scalars', () => {
    const a = vi.fn();
    const b = vi.fn();
    const c = vi.fn();

    const frame = merged([{ middleware: a }, { middleware: ['web', b] }, { middleware: c }]);

    expect(frame!.middleware).toEqual([a, 'web', b, c]);
  });

  it('accumulates withoutMiddleware outer-first', () => {
    const frame = merged([{ withoutMiddleware: 'auth' }, { withoutMiddleware: ['web', 'throttle'] }]);

    expect(frame!.excludedMiddleware).toEqual(['auth', 'web', 'throttle']);
  });

  it('merges where constraints with inner precedence', () => {
    const frame = merged([{ where: { id: '[0-9]+', slug: '[a-z]+' } }, { where: { slug: '[a-z-]+' } }]);

    expect(frame!.where).toEqual({ id: '[0-9]+', slug: '[a-z-]+' });
  });

  it('joins namespaces and honours absolute segments', () => {
    expect(merged([{ namespace: 'Admin' }, { namespace: 'Users' }])!.namespace).toBe('Admin\\Users');
    expect(merged([{ namespace: 'Admin' }, { namespace: '\\Root' }])!.namespace).toBe('Root');
    expect(merged([{ prefix: 'x' }, { namespace: 'Admin' }])!.namespace).toBe('Admin');
  });

  it('resolves scoped-binding booleans with inner precedence', () => {
    expect(merged([{ scopeBindings: true }])!.scopeBindings).toBe(true);
    expect(merged([{ scopeBindings: true }, { withoutScopedBindings: true }])!.scopeBindings).toBe(false);
    expect(merged([{ withoutScopedBindings: true }, { scopeBindings: true }])!.scopeBindings).toBe(true);
    expect(merged([{ scopeBindings: true }, { prefix: 'x' }])!.scopeBindings).toBe(true);
    expect(merged([{ prefix: 'x' }])!.scopeBindings).toBeUndefined();
  });

  it('appends can entries and keeps the innermost missing callback', () => {
    const first = () => {};
    const second = () => {};

    const frame = merged([{ can: [['view', 'post']], missing: first }, { can: [['update']] }]);

    expect(frame!.can).toEqual([['view', 'post'], ['update']]);
    expect(frame!.missing).toBe(first);

    expect(merged([{ missing: first }, { missing: second }])!.missing).toBe(second);
  });
});
