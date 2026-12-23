/**
 * Pivot model unit tests
 *
 * These pin the pivot contract against a recording adapter: which SQL the
 * relation issues (always parameterised, always qualified against the pivot
 * table), how `pivot_*` select aliases are migrated onto a real Pivot model
 * during hydration, and what the change summaries of sync/toggle report.
 * The SQLite suite proves the same behaviour against a real database.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DatabaseManager } from '@/Database/DatabaseManager';
import { Ensemble } from '@/Database/Ensemble/Ensemble';
import { EnsembleCollection } from '@/Database/Ensemble/EnsembleCollection';
import { BelongsToMany } from '@/Database/Ensemble/Relations/BelongsToMany';
import { MorphMap } from '@/Database/Ensemble/Relations/MorphMap';
import { MorphPivot } from '@/Database/Ensemble/Relations/MorphPivot';
import { MorphToMany } from '@/Database/Ensemble/Relations/MorphToMany';
import { Pivot } from '@/Database/Ensemble/Relations/Pivot';
import { recordAdapter, type ExecutedQuery } from './Query/support';

// ---------------------------------------------------------------------------
// Recording helpers
// ---------------------------------------------------------------------------

function useRecorder(rows: any[] = []): ExecutedQuery[] {
  const { adapter, queries } = recordAdapter({ select: rows, update: 1, delete: 1 });

  installManager(adapter);

  return queries;
}

/**
 * A recorder whose selects consume queued row sets in call order, so the
 * pivot read inside `sync` can return something different from the model
 * query before or after it. Writes report one affected row each.
 */
function useSelectQueue(queues: any[][]): ExecutedQuery[] {
  const { adapter, queries } = recordAdapter();
  const remaining = [...queues];

  vi.mocked(adapter.select).mockImplementation(async (sql: string, bindings: any[] = []) => {
    queries.push({ method: 'select', sql, bindings });
    return remaining.shift() ?? [];
  });

  vi.mocked(adapter.insert).mockImplementation(async (sql: string, bindings: any[] = []) => {
    queries.push({ method: 'insert', sql, bindings });
    return 1;
  });

  for (const method of ['update', 'delete'] as const) {
    vi.mocked(adapter[method]).mockImplementation(async (sql: string, bindings: any[] = []) => {
      queries.push({ method, sql, bindings });
      return 1;
    });
  }

  installManager(adapter);

  return queries;
}

function installManager(adapter: any): void {
  const manager = new DatabaseManager({
    default: 'test',
    connections: {
      test: { adapter: 'recording', driver: 'sqlite', database: ':memory:' },
    },
  });
  manager.registerAdapter('recording', () => adapter);
  Ensemble.setConnectionResolver(manager);
}

// ---------------------------------------------------------------------------
// Test models
// ---------------------------------------------------------------------------

class Role extends Ensemble {
  static fillable: string[] = ['name'];

  getTable(): string {
    return 'roles';
  }
}

class User extends Ensemble {
  static fillable: string[] = ['name'];

  getTable(): string {
    return 'users';
  }

  roles(): BelongsToMany<Role, any> {
    return this.belongsToMany(Role, 'role_user', 'user_id', 'role_id').withPivot('expires_at');
  }
}

class ExpiringRoleUser extends Pivot {
  static casts: Record<string, any> = { expires_at: 'datetime' };
}

class ExpiringUser extends User {
  expiringRoles(): BelongsToMany<Role, any> {
    return this.belongsToMany(Role, 'role_user', 'user_id', 'role_id').withPivot('expires_at').using(ExpiringRoleUser);
  }
}

class TaggedUser extends User {
  tags(): MorphToMany<Tag, any> {
    return this.morphToMany(Tag, 'taggable');
  }
}

class Tag extends Ensemble {
  static fillable: string[] = ['name'];

  getTable(): string {
    return 'tags';
  }
}

/**
 * A persisted parent the relations can hang pivot rows off
 */
function parentWithKey(id: number = 10, Model: any = User): any {
  const model = new Model();
  model.setAttribute('id', id);
  model.exists = true;
  return model;
}

// ---------------------------------------------------------------------------

describe('pivot models', () => {
  afterEach(() => {
    MorphMap.clear();
  });

  // -------------------------------------------------------------------------
  // attach: parameterised pivot writes
  // -------------------------------------------------------------------------

  it('writes attachment rows as parameterised inserts and reports the count', async () => {
    const queries = useRecorder();

    const attached = await parentWithKey().roles().attach([1, 2], { expires_at: 'never' });

    expect(attached).toBe(2);

    const insert = queries.find((query) => query.method === 'insert');
    expect(insert?.sql).toContain('INSERT INTO "role_user"');
    expect(insert?.sql).toContain('?, ?');
    // Every value travels as a binding, never as SQL text
    expect(insert?.sql).not.toContain('never');
    expect(insert?.bindings).toEqual(expect.arrayContaining([1, 2, 10, 'never', 'never']));
  });

  it('collapses duplicate ids within one attach call', async () => {
    const queries = useRecorder();

    const attached = await parentWithKey().roles().attach([1, 1, 2]);

    expect(attached).toBe(2);

    const insert = queries.find((query) => query.method === 'insert');
    expect(insert?.sql.match(/\(\?, \?\)/g)).toHaveLength(2);
  });

  it('refuses to attach for a parent that has no key yet', async () => {
    useRecorder();

    await expect(new User().roles().attach([1])).rejects.toThrow(/Parent key must be set/);
  });

  it('fills pivot timestamp columns declared through withTimestamps', async () => {
    const queries = useRecorder();

    const relation = parentWithKey().roles().withTimestamps();

    await relation.attach(1);

    const insert = queries.find((query) => query.method === 'insert');
    expect(insert?.sql).toContain('"created_at"');
    expect(insert?.sql).toContain('"updated_at"');
    expect(insert?.bindings.filter((binding) => binding instanceof Date)).toHaveLength(2);
  });

  it('gives new pivot rows the withPivotValue defaults and filters by them', async () => {
    const queries = useRecorder();

    const relation = parentWithKey().roles().withPivotValue('tenant', 'acme');

    await relation.attach(1);

    const insert = queries.find((query) => query.method === 'insert');
    expect(insert?.bindings).toContain('acme');

    await relation.getResults();

    const select = queries.find((query) => query.method === 'select');
    expect(select?.sql).toContain('"role_user"."tenant" = ?');
  });

  // -------------------------------------------------------------------------
  // Reading: pivot_* naming and Pivot hydration
  // -------------------------------------------------------------------------

  it('selects the pivot columns under pivot_ aliases qualified to the pivot table', async () => {
    const queries = useRecorder();

    await parentWithKey().roles().get();

    const select = queries.find((query) => query.method === 'select');
    expect(select?.sql).toContain('"role_user"."user_id" as "pivot_user_id"');
    expect(select?.sql).toContain('"role_user"."role_id" as "pivot_role_id"');
    expect(select?.sql).toContain('"role_user"."expires_at" as "pivot_expires_at"');
    expect(select?.sql).toContain('INNER JOIN "role_user"');
  });

  it('migrates pivot_* attributes onto a Pivot model hung off the related row', async () => {
    useRecorder([
      { id: 1, name: 'Admin', pivot_user_id: 10, pivot_role_id: 1, pivot_expires_at: '2027-01-01 00:00:00' },
    ]);

    const [role] = await parentWithKey().roles().get();

    const pivot = role.getRelation('pivot');

    expect(pivot).toBeInstanceOf(Pivot);
    expect(pivot.getAttribute('expires_at')).toBe('2027-01-01 00:00:00');
    expect(pivot.getAttribute('user_id')).toBe(10);
    expect(pivot.getForeignKey()).toBe('user_id');
    expect(pivot.getRelatedKey()).toBe('role_id');
    expect(pivot.getTable()).toBe('role_user');
    expect(pivot.exists).toBe(true);

    // The prefixed columns leave the related model for good
    expect(role.getAttributes()).not.toHaveProperty('pivot_user_id');
    expect(role.getAttribute('name')).toBe('Admin');
  });

  it('serializes the pivot alongside the model and drops it from raw attributes', async () => {
    useRecorder([
      { id: 1, name: 'Admin', pivot_user_id: 10, pivot_role_id: 1, pivot_expires_at: '2027-01-01 00:00:00' },
    ]);

    const [role] = await parentWithKey().roles().get();

    const object = role.toObject();

    expect(object.name).toBe('Admin');
    expect(object.pivot).toEqual({
      user_id: 10,
      role_id: 1,
      expires_at: '2027-01-01 00:00:00',
    });
  });

  it('hydrates the pivot under a custom accessor set through as()', async () => {
    useRecorder([{ id: 1, name: 'Admin', pivot_user_id: 10, pivot_role_id: 1, pivot_expires_at: null }]);

    const relation = parentWithKey().roles().as('meta');
    expect(relation.getPivotAccessor()).toBe('meta');

    const [role] = await relation.get();

    expect(role.getRelation('pivot')).toBeUndefined();
    expect(role.getRelation('meta')).toBeInstanceOf(Pivot);
    expect(role.toObject().meta).toEqual({ user_id: 10, role_id: 1, expires_at: null });
  });

  it('hydrates custom pivot classes so their casts apply to pivot attributes', async () => {
    useRecorder([
      { id: 1, name: 'Admin', pivot_user_id: 10, pivot_role_id: 1, pivot_expires_at: '2027-01-01 00:00:00' },
    ]);

    const [role] = await parentWithKey(10, ExpiringUser).expiringRoles().get();

    const pivot = role.getRelation('pivot');

    expect(pivot).toBeInstanceOf(ExpiringRoleUser);
    expect(pivot.getAttribute('expires_at')).toBeInstanceOf(Date);
  });

  it('enables pivot timestamps on custom classes through the relation declaration', async () => {
    useRecorder([{ id: 1, name: 'Admin', pivot_user_id: 10, pivot_role_id: 1, pivot_added_on: '2026-01-01 10:00:00' }]);

    const relation = parentWithKey().roles().withTimestamps('added_on', 'changed_on');

    const [role] = await relation.get();

    const pivot = role.getRelation('pivot');

    expect(pivot.getCreatedAtColumn()).toBe('added_on');
    expect(pivot.getUpdatedAtColumn()).toBe('changed_on');
  });

  // -------------------------------------------------------------------------
  // Pivot queries
  // -------------------------------------------------------------------------

  it('keeps pivot wheres qualified on the relation and usable on pivot writes', async () => {
    const queries = useRecorder();

    const relation = parentWithKey().roles();

    relation.wherePivot('expires_at', '>', 'soon');
    relation.wherePivotIn('role_id', [1, 2]);
    relation.wherePivotNull('expires_at');

    await relation.getResults();

    const select = queries.find((query) => query.method === 'select');
    expect(select?.sql).toContain('"role_user"."expires_at" > ?');
    expect(select?.sql).toContain('"role_user"."role_id" IN (?, ?)');
    expect(select?.sql).toContain('"role_user"."expires_at" IS NULL');

    // The same restrictions narrow the pivot-only detach statement
    await relation.detach();

    const deleteQuery = queries.find((query) => query.method === 'delete');
    expect(deleteQuery?.sql).toContain('"expires_at" > ?');
    expect(deleteQuery?.sql).toContain('"user_id" = ?');
    expect(deleteQuery?.bindings).toEqual(expect.arrayContaining(['soon', 1, 2, 10]));
  });

  it('returns the relation from wherePivot so pivot operations chain', async () => {
    useRecorder();

    const user = parentWithKey();

    const relation = user.roles().wherePivot('expires_at', 'never').orderByPivot('expires_at', 'desc');

    expect(relation).toBeInstanceOf(BelongsToMany);
  });

  // -------------------------------------------------------------------------
  // sync / toggle change summaries
  // -------------------------------------------------------------------------

  it('reports attached, detached and updated ids from sync', async () => {
    const queries = useSelectQueue([[{ role_id: 1 }, { role_id: 2 }]]);

    const changes = await parentWithKey()
      .roles()
      .sync({
        2: { expires_at: 'later' },
        3: { expires_at: 'new' },
      });

    expect(changes).toEqual({ attached: [3], detached: [1], updated: [2] });

    const deleteQuery = queries.find((query) => query.method === 'delete');
    expect(deleteQuery?.bindings).toContain(1);

    const insert = queries.find((query) => query.method === 'insert');
    expect(insert?.bindings).toEqual(expect.arrayContaining([3, 10, 'new']));

    const update = queries.find((query) => query.method === 'update');
    expect(update?.bindings).toEqual(expect.arrayContaining([2, 'later']));
  });

  it('attaches records with their own pivot values so sync keeps extras', async () => {
    const queries = useSelectQueue([[]]);

    const changes = await parentWithKey()
      .roles()
      .sync({
        1: { expires_at: 'first' },
        2: { expires_at: 'second' },
      });

    expect(changes.attached).toEqual([1, 2]);

    // Each record travels with its own pivot values, not the first one's
    const written = queries.filter((query) => query.method === 'insert').flatMap((query) => query.bindings);
    expect(written).toContain('first');
    expect(written).toContain('second');
  });

  it('leaves existing rows untouched when a plain sync repeats them', async () => {
    const queries = useSelectQueue([[{ role_id: 1 }, { role_id: 2 }]]);

    const changes = await parentWithKey().roles().sync([1, 2]);

    expect(changes).toEqual({ attached: [], detached: [], updated: [] });
    expect(queries.filter((query) => query.method === 'insert')).toHaveLength(0);
    expect(queries.filter((query) => query.method === 'update')).toHaveLength(0);
    expect(queries.filter((query) => query.method === 'delete')).toHaveLength(0);
  });

  it('syncs without detaching and with shared pivot values', async () => {
    const queries = useSelectQueue([[{ role_id: 1 }], [{ role_id: 1 }]]);

    const kept = await parentWithKey().roles().syncWithoutDetaching([2]);
    expect(kept).toEqual({ attached: [2], detached: [], updated: [] });

    const shared = await parentWithKey().roles().syncWithPivotValues([3], { expires_at: 'shared' });
    expect(shared.attached).toEqual([3]);

    const insert = queries.filter((query) => query.method === 'insert');
    expect(insert[0].bindings).toContain(2);
    expect(insert[1].bindings).toContain('shared');
  });

  it('toggles attached rows off and missing rows on', async () => {
    const queries = useSelectQueue([[{ role_id: 1 }]]);

    const changes = await parentWithKey().roles().toggle([1, 2]);

    expect(changes).toEqual({ attached: [2], detached: [1] });

    expect(queries.some((query) => query.method === 'delete')).toBe(true);

    const insert = queries.find((query) => query.method === 'insert');
    expect(insert?.bindings).toEqual(expect.arrayContaining([2, 10]));
  });

  it('updateExistingPivot writes through the pivot keys only', async () => {
    const queries = useRecorder();

    const updated = await parentWithKey().roles().updateExistingPivot(2, { expires_at: 'extended' });

    expect(updated).toBe(1); // the recorder reports one affected row

    const update = queries.find((query) => query.method === 'update');
    expect(update?.sql).toContain('UPDATE "role_user"');
    expect(update?.sql).toContain('"user_id" = ?');
    expect(update?.sql).toContain('"role_id" IN (?)');
    expect(update?.bindings).toContain('extended');
  });

  // -------------------------------------------------------------------------
  // Morph pivots
  // -------------------------------------------------------------------------

  it('writes the morph type with every pivot row and reads it back on a MorphPivot', async () => {
    MorphMap.set({ tagged_user: TaggedUser });

    const queries = useRecorder([
      { id: 7, name: 'news', pivot_taggable_id: 10, pivot_tag_id: 7, pivot_taggable_type: 'tagged_user' },
    ]);

    const relation = parentWithKey(10, TaggedUser).tags();
    expect(relation).toBeInstanceOf(MorphToMany);

    await relation.attach(7);

    const insert = queries.find((query) => query.method === 'insert');
    expect(insert?.sql).toContain('"taggable_type"');
    expect(insert?.bindings).toContain('tagged_user');

    const [tag] = await relation.get();

    const select = queries.find((query) => query.method === 'select');
    expect(select?.sql).toContain('"taggables"."taggable_type" as "pivot_taggable_type"');

    const pivot = tag.getRelation('pivot');

    expect(pivot).toBeInstanceOf(MorphPivot);
    expect(pivot.getMorphType()).toBe('taggable_type');
    expect(pivot.getMorphClassValue()).toBe('tagged_user');
    expect(pivot.getAttribute('taggable_type')).toBe('tagged_user');
  });

  it('constrains pivot statements for morph relations by the morph type', async () => {
    MorphMap.set({ tagged_user: TaggedUser });

    const queries = useRecorder();

    const relation = parentWithKey(10, TaggedUser).tags();

    await relation.detach([7]);

    const deleteQuery = queries.find((query) => query.method === 'delete');
    expect(deleteQuery?.sql).toContain('"taggable_type" = ?');
    expect(deleteQuery?.bindings).toContain('tagged_user');

    await relation.wherePivotType('video').getResults();

    const select = queries.filter((query) => query.method === 'select').pop();
    expect(select?.sql).toContain('"taggables"."taggable_type" IN (?)');
    expect(select?.bindings).toContain('video');
  });

  it('routes custom-class detach through the pivot model', async () => {
    const queries = useSelectQueue([[{ user_id: 10, role_id: 1 }]]);

    const detached = await parentWithKey().roles().using(ExpiringRoleUser).detach([1]);

    expect(detached).toBe(1);

    // The delete is keyed by the pivot pair, not a primary key
    const deleteQuery = queries.find((query) => query.method === 'delete');
    expect(deleteQuery?.sql).toContain('"user_id" = ?');
    expect(deleteQuery?.sql).toContain('"role_id" = ?');
  });

  it('serializes loaded collections carrying hydrated pivots', async () => {
    useRecorder([
      { id: 1, name: 'Admin', pivot_user_id: 10, pivot_role_id: 1, pivot_expires_at: 'never' },
      { id: 2, name: 'Editor', pivot_user_id: 10, pivot_role_id: 2, pivot_expires_at: null },
    ]);

    const roles = await parentWithKey().roles().get();

    const collection = new EnsembleCollection(roles);
    const objects = collection.toArray();

    expect(objects.map((object) => object.pivot.expires_at)).toEqual(['never', null]);
  });
});
