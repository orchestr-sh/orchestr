# Orchestr

A 1:1 Laravel replica in TypeScript. Write elegant backend applications with ActiveRecord models (called Ensembles), relationships, query building, queues, caching, scheduling, and more - the same architecture Laravel ships, on Node.js.

Requires Node `^22.18.0 || >=24.0.0` and TypeScript `>=5`.

<details>
<summary><strong>Contents</strong></summary>

- [Installation](#installation)
- [Quick Start](#quick-start)
- [Models (Ensembles)](#models-ensembles)
- [Querying](#querying)
- [Relationships](#relationships)
- [@DynamicRelation Decorator](#dynamicrelation-decorator)
- [Pagination](#pagination)
- [Migrations](#migrations)
- [Seeders](#seeders)
- [Model Factories](#model-factories)
- [Events and Listeners](#events-and-listeners)
- [Controllers](#controllers)
- [FormRequest Validation](#formrequest-validation)
- [Route Model Binding](#route-model-binding)
- [Routing](#routing)
- [API Resources](#api-resources)
- [Exception Handling](#exception-handling)
- [Session & CSRF Protection](#session--csrf-protection)
- [Log Context](#log-context)
- [Hashing & Encryption](#hashing--encryption)
- [Signed URLs](#signed-urls)
- [Authentication](#authentication)
- [Password Resets & Email Verification](#password-resets--email-verification)
- [Authorization](#authorization)
- [Filesystem & File Uploads](#filesystem--file-uploads)
- [Image Processing](#image-processing)
- [Mail](#mail)
- [Notifications](#notifications)
- [HTTP Client](#http-client)
- [Process Execution](#process-execution)
- [Concurrent Tasks](#concurrent-tasks)
- [Localization](#localization)
- [Collections, Strings & Helpers](#collections-strings--helpers)
- [Configuration & Environment](#configuration--environment)
- [Service Container](#service-container)
- [Queue System](#queue-system)
- [Cache System](#cache-system)
- [Task Scheduling](#task-scheduling)
- [View System](#view-system)
- [API Reference](#api-reference)
- [Deploying](#deploying)
- [Features](#features)

</details>

## Installation

```bash
npm install @orchestr-sh/orchestr
```

`drizzle-orm` and `reflect-metadata` are regular dependencies and install with the package. Database drivers (`better-sqlite3`, `mysql2`, `postgres`) ship as optional dependencies and are auto-installed by npm; feature add-ons stay opt-in as optional peer dependencies:

```bash
npm install bcrypt        # or argon2 - for those Hash drivers
npm install @faker-js/faker  # for fake() in model factories
npm install ioredis       # for the redis queue / cache drivers
npm install @aws-sdk/client-s3 @aws-sdk/s3-request-presigner  # for the s3 filesystem disk
```

### CLI Setup

After installation, the `orchestr` command will be available in your project via `npx`:

```bash
# Run orchestr commands
npx orchestr make:event UserRegistered
npx orchestr make:controller UserController
npx orchestr make:migration create_users_table
npx orchestr migrate

# Or add to package.json scripts for convenience
{
  "scripts": {
    "orchestr": "orchestr"
  }
}

# Then run with npm
npm run orchestr make:event UserRegistered
```

For global installation (optional):

```bash
npm install -g @orchestr-sh/orchestr

# Now use orchestr directly
orchestr make:event UserRegistered
orchestr migrate
```

## Quick Start

```typescript
import 'reflect-metadata';
import {
  Application,
  Kernel,
  ConfigServiceProvider,
  DatabaseServiceProvider,
  RouteServiceProvider,
  Route,
} from '@orchestr-sh/orchestr';

const app = new Application(process.cwd()); // loads .env in the constructor

// Configure the database (or keep these values in config/database.ts - see Configuration & Environment)
app.register(new ConfigServiceProvider(app, {
  database: {
    default: 'sqlite',
    connections: {
      sqlite: {
        adapter: 'drizzle',
        driver: 'sqlite',
        database: './database.db',
      },
    },
  },
}));
app.register(DatabaseServiceProvider); // binds the 'db' manager
app.register(RouteServiceProvider); // binds the router and activates facades (Route, Config, DB, ...)

await app.boot();

// Define routes
Route.get('/', async (req, res) => {
  return res.json({ message: 'Welcome to Orchestr!' });
});

// Start the server
const kernel = new Kernel(app);
kernel.listen(3000);
```

## Models (Ensembles)

Ensembles are ActiveRecord models with a fluent API for querying and relationships.

```typescript
import { Ensemble } from '@orchestr-sh/orchestr';

export class User extends Ensemble {
  protected table = 'users';
  static fillable = ['name', 'email', 'password'];
  protected hidden = ['password'];
}

// Query
const users = await User.query().where('active', true).get();
const user = await User.find(1);

// Create
const user = await User.create({ name: 'John', email: 'john@example.com' });

// Update - attribute changes go through setAttribute()/fill();
// plain property writes are not tracked, so save() would have nothing to flush
user.setAttribute('name', 'Jane');
await user.save();

// Delete
await user.delete();
```

### Mass Assignment (fillable / guarded)

Ensembles protect against mass-assignment vulnerabilities the same way Laravel does. You declare which attributes are safe to fill in bulk by setting `fillable`, or which attributes are blocked by setting `guarded`.

#### Recommended: static properties

Declare `fillable` and `guarded` as `static` class properties. This is the cleanest approach because static properties exist on the class itself before any constructor runs, so the values are always available when `fill()` is called during construction.

```typescript
export class User extends Ensemble {
  static fillable = ['name', 'email', 'password'];
}

export class Post extends Ensemble {
  static guarded = ['id', 'user_id'];
}

// No constructor needed – mass assignment works immediately
const user = await User.create({ name: 'Alice', email: 'alice@example.com' });
```

Setting `static guarded = []` makes all attributes mass-assignable (equivalent to Laravel's "unguarded" model):

```typescript
export class LogEntry extends Ensemble {
  static guarded = [];
}
```

#### Legacy / fallback: instance properties

Before static properties were supported, the workaround was to declare `protected fillable` as an instance field initialiser and then call `this.fill()` manually in the constructor after `super()` had already run:

```typescript
// Only needed if you cannot use static properties for some reason.
export class User extends Ensemble {
  protected fillable = ['name', 'email', 'password'];

  constructor(attributes: Record<string, any> = {}, fromDatabase = false) {
    super({}, fromDatabase); // pass empty attrs to super so fill() runs before fillable is set
    this.fill(attributes);   // re-run fill now that this.fillable is initialised
  }
}
```

This pattern still works but is more verbose. Prefer `static fillable` / `static guarded` for all new models.

#### How resolution works

When `isFillable()` is called, the lookup order is:

1. **`static fillable` on the concrete class** — checked first via `Object.prototype.hasOwnProperty`. If the subclass has defined its own static property it is used as the authoritative allow-list.
2. **`this.fillable` (instance property)** — the fallback for models that use the constructor-override pattern or that inherit the base class default (`[]`).

The same two-step lookup applies to `guarded`. Models that define neither property behave identically to before: the base-class default of `guarded = ['*']` blocks all mass assignment.

### Observers

Observers group model event listeners into a single class, like Laravel's Eloquent observers. Each lifecycle hook (`creating`, `created`, `updating`, `updated`, `saving`, `saved`, `deleting`, `deleted`, `retrieved`, `restoring`, `restored`, `forceDeleting`, `forceDeleted`) runs when present on the observer. Halting events abort the operation when a hook returns `false`.

```typescript
import { Ensemble, ObservedBy } from '@orchestr-sh/orchestr';

class UserObserver {
  creating(user: Ensemble) {
    // runs before the insert; return false to halt it
  }

  saved(user: Ensemble) {
    // runs after every successful save
  }
}

// Register imperatively…
User.observe(UserObserver);

// …or declaratively with the class decorator
@ObservedBy(UserObserver)
class DecoratedUser extends Ensemble {}
```

Observers are registered per model class and inherit down to subclasses. They fire through the same model-event path as the global dispatcher, so `Event.listen(ModelSaved, …)` keeps working alongside them.

### Scopes

**Local scopes** are `scope*` methods on the model. The Ensemble query builder resolves unknown method calls to them, so they chain like any other builder call:

```typescript
class Post extends Ensemble {
  scopePublished(builder) {
    builder.where('is_published', '=', 1);
  }
}

const posts = await Post.query().published().latest().get();
```

**Global scopes** apply automatically to every query for the model — selects, aggregates/counts and eager loads:

```typescript
import type { Scope, EnsembleBuilder, Ensemble } from '@orchestr-sh/orchestr';

class PublishedScope implements Scope {
  apply(builder: EnsembleBuilder<any>, model: Ensemble): void {
    builder.where('is_published', '=', 1);
  }
}

Post.addGlobalScope(new PublishedScope());
Post.addGlobalScope('tenant', (builder) => builder.where('tenant_id', '=', 5));

// Opt out per query:
await Post.withoutGlobalScope('PublishedScope').get();
await Post.query().withoutGlobalScopes().get(); // remove all
```

### Soft Deletes

Models that should survive deletion opt in with `static softDeletes`. `delete()` then stamps the `deleted_at` column instead of removing the row, and a `SoftDeletingScope` registered on the model keeps trashed rows out of every query — selects, aggregates, eager loads and relationship queries alike. The column is always cast to a `Date`, and a soft delete touches `updated_at` when the model timestamps.

```typescript
import { SoftDeletingScope } from '@orchestr-sh/orchestr';

class User extends Ensemble {
  protected static softDeletes = true;
  static fillable = ['name'];
}

const user = await User.find(1);
await user.delete(); // UPDATE users SET deleted_at = ... — the row stays

user.trashed(); // true
await User.query().get(); // excludes trashed rows
await User.query().withTrashed().get(); // includes them
await User.query().onlyTrashed().get(); // only trashed rows
await User.query().withTrashed().withoutTrashed().get(); // exclude again

await user.restore(); // clears deleted_at; the user is visible again
await user.forceDelete(); // hard DELETE, removes the row

// Builder-wide operations
await User.query().restore(); // clear deleted_at on all matching trashed rows
await User.query().onlyTrashed().forceDelete(); // purge trashed rows
await User.query().forceDelete(); // purge every matching row, trashed or not

// Eager loads respect the scope too; opt relations into trashed rows:
await User.query().withTrashedRelations().with('posts.comments').get();
```

The scope can also be removed like any global scope, e.g. `User.query().withoutGlobalScope(SoftDeletingScope)`, and models expose `getDeletedAtColumn()` / `getQualifiedDeletedAtColumn()` for custom column names via `protected static DELETED_AT`. Soft deletes fire the `deleting`, `softDeleting`, `softDeleted`, `deleted`, `restoring`, `restored`, `forceDeleting` and `forceDeleted` hooks, so observers and listeners can react to or halt each phase. Models without the flag keep plain hard-delete behaviour.

### Everyday Conveniences

The Eloquent habits that are not querying or persistence, in the same shape - each one runs through the model's own builder and connection, so nothing here is a second way to write SQL.

```typescript
// Find or write, in one call
const user = await User.firstOrCreate({ email: 'ada@example.com' }, { name: 'Ada' });
const raced = await User.createOrFirst({ email: 'ada@example.com' }, { name: 'Ada' }); // insert first
const built = await User.firstOrNew({ email: 'ada@example.com' }, { name: 'Ada' }); // unsaved
const missing = await User.findOrNew(42); // carries the key it looked for
await User.updateOrCreate({ email: 'ada@example.com' }, { name: 'Augusta' });
await User.incrementOrCreate({ key: 'daily' }, 'count', 1, 5); // seed the default, or count on
await User.forceCreate({ email: 'ada@example.com', is_admin: true }); // past the fillable list
await User.createQuietly({ email: 'ada@example.com' }); // written, nobody notified
await User.forceCreateQuietly({ email: 'grace@example.com', is_admin: true });

// Bulk writes, one statement each
await User.upsert([{ email: 'ada@example.com', name: 'Ada' }], 'email'); // conflict rule + timestamps
await User.query().updateOrInsert({ email: 'ada@example.com' }, { name: 'Ada' });
await User.query().incrementEach({ votes: 2, views: 5 }); // several columns, atomically
await User.query().decrementEach({ votes: 1 });
await User.query().touch(); // stamp every matching row's clock

// One row, loudly
const only = await User.sole(); // throws if the query is not exactly one row
const ada = await User.firstWhere('name', 'Ada');
const name = await User.value('name');
const emails = await User.pluck('email');
const keyed = await User.pluck('email', 'id'); // ...or under another column
const firstOrFail = await User.query().firstOrFail(); // ...or the exception
const votes = await User.query().valueOrFail('votes'); // ...one column, loudly

// Reading in bulk, without loading the table into memory
const byId = await User.query().findMany([1, 2, 3]); // empty ids never query
const keys = await User.query().where('active', true).modelKeys(); // keys only
const page = await User.query().getModels(); // hydrate, skip the eager loads
const rows = await User.query().toBase().get(); // plain rows, scopes applied

// Walk large result sets lazily (see also Query Builder Methods)
for await (const post of Post.query().lazy(500)) {
  await handle(post); // one page fetched per pull, eager loads included
}
for await (const post of Post.query().cursor()) {
  await handle(post); // one statement, models hydrated as you go
}
await Post.query().chunkById(500, async (posts) => handle(posts)); // keyset pages: stable under inserts

// Instance writes
await user.increment('votes', 2); // UPDATE ... SET votes = votes + 2, memory follows
await user.decrement('votes');
await user.incrementEach({ votes: 2, views: 5 }); // several columns, one statement
await user.decrementEach({ votes: 1 });
await user.update({ name: 'Augusta' }); // fill, then save
await user.touch(); // updated_at only, no other column
const copy = user.replicate(['email']); // unsaved copy, minus the key and what you exclude
await user.push(); // the model and every relation loaded onto it
await user.saveOrFail(); // in a transaction; a cancelled event throws
await user.updateOrFail({ name: 'Augusta' }); // ...same, on the fill-and-save path
await user.deleteOrFail(); // ...and on the way out
await savedElsewhere.saveOrIgnore({}, ['email']); // a unique conflict answers false
await Note.forceDestroy(noteId); // hard-deletes even trashed rows, keyed

// Comparing and reloading
user.is(other); // same class, same key - not the same object
const current = await user.fresh(); // what the table holds, as its own instance
await user.refresh(); // this instance re-read, and its loaded relations with it
await user.refreshForUpdate(); // ...reading through a FOR UPDATE lock (dialect permitting)

// Quiet, briefly
await user.withoutTimestamps(async () => user.save()); // the row's clock does not move
await user.withoutEvents(async () => user.save()); // observers and listeners hear nothing
await user.saveQuietly(); // ...the write-and-stay-silent forms of each operation
await user.updateQuietly({ name: 'Augusta' });
await user.deleteQuietly();
await user.pushQuietly(); // the model and its loaded relations, all silent
const alsoQuiet = await user.replicateQuietly(['email']);
await user.unguard((model) => model.fill({ id: 7 })); // mass assignment protection off
user.reguard();
user.forceFill({ id: 7 }); // ...once, without the window
await Ensemble.withoutEvents(async () => seedRows()); // no model fires an event inside
await Team.withoutTouching(async () => member.save()); // the owner's clock stays put
await Team.withoutTouchingOn([Team, Department], run); // ...for several classes at once
Team.isIgnoringTouch(); // whether that class's touches are switched off right now
await User.query().withSavepointIfNeeded(async () => riskyWrite()); // a savepoint inside an open transaction

// Naming, keys, and where the rows live
user.getKeyName(); // 'id' - and user.setKeyName('uuid') changes it for the instance
user.getQualifiedKeyName(); // 'users.id' - table and key in one name
user.getConnectionName(); // which connection, by name (setConnection('reporting') moves it)
user.setTable('users_2026'); // this instance reads and writes the named table
user.setIncrementing(false); // the caller names the row, not the sequence
user.setPerPage(25); // ...and how many rows a page of its queries takes

// Strictness: mistakes instead of surprises
user.preventLazyLoading(); // reading an unloaded relation is an error
user.shouldBeStrict(); // ...and so is an attribute fill() would drop

// Serialization
user.makeHidden(['token']).makeVisible(['token']); // toObject()/toJSON() follow along
user.append('full_name'); // accessors to add to the serialized form
user.only(['id', 'name']); // ...narrowed, or
user.except(['email']); // ...minus
user.getOriginal('name'); // the value that was read
user.getChanges(); // what the last write put in the table
user.wasChanged('name'); // ...and whether a column was one of them
user.isClean(); // nothing waiting to be written
```

`increment()` and `decrement()` hand the arithmetic to the database (`votes = votes + ?`), so two processes adding to the same column add up rather than overwrite; the model mirrors the amount it asked for, and only the columns that were written stop being dirty. `incrementEach()` and `decrementEach()` move several columns in that one statement - and the builder versions (`User.query().incrementEach(...)`) do the same for every matching row, stamping `updated_at` the way a save would. `firstOrCreate`, `createOrFirst`, `updateOrCreate`, and `incrementOrCreate` all run through the builder's find-or-write family, so the search and the merged attributes are built the same way in each case; a `createOrFirst` insert rides a savepoint when a transaction is already open, so a row refused by the unique index rolls back its own statement and the re-read answers with whoever won.

`upsert()` writes a batch in one statement: the unique columns decide which rows conflict, `created_at` and `updated_at` are woven into the rows going in, and only the columns in the update list refresh on conflict - so an existing row's creation stamp survives while its clock moves. The affected count the driver reports is the return value. `saveOrIgnore()` is the single-row sibling: a unique conflict comes back as `false` instead of an exception, the model stays unsaved, and the `created`/`saved` events never fire for a row that never landed.

Quiet variants (`saveQuietly`, `updateQuietly`, `deleteQuietly`, `pushQuietly`, `replicateQuietly`, `createQuietly`, `forceCreateQuietly`) suppress only model events - observers and listeners hear nothing, database failures still throw - and the `...OrFail` pair runs its write inside a transaction, so a cancelled lifecycle event unwinds the whole attempt. `withoutTouching()` and `withoutTouchingOn()` keep chaperoned owner rows out of a write's blast radius for the length of a callback, and `isIgnoringTouch()` answers whether a class is currently switched off.

`refresh()` re-reads the row - with the global scopes off, since the row is addressed by its key, not by a listing - and then re-runs the eager load for every relation the model already carries, so the children move with the parent; pivot rows are not relations a model can re-query and stay put. `refreshForUpdate()` does the same through a locked read; dialects without row locks (SQLite) compile the lock away. On the bulk side, `lazy`/`lazyById`/`cursor` hand back `LazyCollection`s that fetch only as the consumer pulls - a page per pull, or one streamed statement for `cursor` - and `chunkById` moves its window by the last key seen, so rows written while the walk runs can never shift a page out from under it.

### Attribute Casting

Casts shape what a column means on the way in and the way out: `setAttribute` runs the cast's `set` and stores its result (so the database bindings carry the stored form), while `getAttribute`, `toObject`, `toJSON` and dirty comparison run its `get`. Everything resolves through one registry, so the read path and the persistence path cannot disagree.

```typescript
import { AsArrayObject, AsCollection, AsStringable, Ensemble } from '@orchestr-sh/orchestr';

class Post extends Ensemble {
  static fillable = ['title', 'body', 'options', 'tags', 'views', 'published_at'];

  static casts = {
    views: 'int',                      // int/real/string/bool, decimal:2, json, array, object
    body: 'encrypted',                 // ciphertext at rest, plaintext on read
    options: AsArrayObject,            // read/write an object with array semantics
    tags: AsCollection,                // a Support Collection, stored as JSON
    slug: 'AsStringable',              // a fluent Stringable
    published_at: 'datetime',          // date / datetime:Y-m-d H:i / timestamp / immutable_date
  };
}

post.getAttribute('tags'); // Collection(['laravel']) - toObject() hands back the array
post.setAttribute('tags', ['laravel', 'orchestr']); // writes go through the cast's set
```

Enums, aggregates and modern accessors come from the same vocabulary Laravel ships:

```typescript
import { AsEncryptedCollection, Attribute, CastRegistry, Ensemble, Str } from '@orchestr-sh/orchestr';

enum Status { Draft = 'draft', Published = 'published' }
CastRegistry.registerEnum('Status', Status); // makes 'enum:Status' resolvable

class Article extends Ensemble {
  static casts = {
    status: 'enum:Status',                   // string column <-> enum member
    flags: 'AsEnumCollection:Status',        // JSON array of enum values
    labels: AsEncryptedCollection,           // one payload per item
  };

  // Modern accessor: camelCase of the column, same as Laravel's Attribute::make
  protected firstName(): Attribute {
    return Attribute.make(
      (value, attributes) => value ?? `${attributes.given_name} ${attributes.family_name}`,
      (value) => String(value).toLowerCase()
    );
  }

  // ...or as a property
  slug = Attribute.make({ set: (value) => Str.slug(value) });

  // The legacy pair still works and still wins where both exist
  getTaglineAttribute() {
    return `~ ${this.getAttribute('tagline')}`;
  }
}
```

Custom casts implement the `CastsAttributes` contract - `get` and `set` - and register by name instead of editing a switch (`php artisan make:cast` scaffolds one). `mergeCasts`, `getCasts`, `ensureCastsAreStringValues` and `hasCast(key, types?)` expose the metadata; dirty tracking compares cast values rather than stored bytes, so re-encrypting the same plaintext or rewriting the same JSON is not a change. `Ensemble.encryptUsing(crypter)` and `Ensemble.hashUsing(hasher)` install the services `encrypted`, `AsEncryptedCollection` and `hashed` run through - the providers wire both automatically when the container is booted.

## Querying

Fluent query builder with chainable methods.

```typescript
import { DB } from '@orchestr-sh/orchestr';

// Query builder
const users = await DB.table('users')
  .where('votes', '>', 100)
  .orderBy('created_at', 'desc')
  .limit(10)
  .get();

// Using models
const posts = await Post.query()
  .where('published', true)
  .with('author')
  .get();

// Aggregates
const count = await Post.query().count();
const avg = await Post.query().avg('views');
```

Both builders resolve `get()` to plain arrays (of rows or models) - wrap results in `collect(...)` for the fluent `Collection` API, and see [Pagination](#pagination) for `paginate()` / `cursorPaginate()` on the Ensemble builder.

## Relationships

### Standard Relationships

```typescript
import { Ensemble, HasMany, BelongsTo, DynamicRelation } from '@orchestr-sh/orchestr';

export class User extends Ensemble {
  protected table = 'users';

  @DynamicRelation
  posts(): HasMany<Post, User> {
    return this.hasMany(Post);
  }
}

export class Post extends Ensemble {
  protected table = 'posts';

  @DynamicRelation
  user(): BelongsTo<User, this> {
    return this.belongsTo(User);
  }
}

// Use relationships
const user = await User.find(1);
const posts = await user.posts().get(); // Query builder
const posts = await user.posts; // Direct access (via @DynamicRelation)

// Eager loading
const users = await User.query().with('posts').get();

// Nested eager loading
const posts = await Post.query().with('user.posts').get();

// ...constrained, listed in any spelling `with` shares with `load`
await User.query()
  .with({ posts: (q: any) => q.getQuery().where('published', true) })
  .get();
await Post.query().with('comments:body,votes').get(); // select the relation's columns too

// And onto a model you already have - same machinery, one query per level
await user.load('posts.comments');
```

### Many-to-Many

```typescript
import { Ensemble, BelongsToMany, DynamicRelation } from '@orchestr-sh/orchestr';

export class User extends Ensemble {
  @DynamicRelation
  roles(): BelongsToMany<Role, User> {
    return this.belongsToMany(Role, 'role_user')
      .withPivot('expires_at')
      .withTimestamps();
  }
}

// Attach/Detach
await user.roles().attach([1, 2, 3]);
await user.roles().attach(4, { expires_at: '2027-01-01' }); // pivot values per row
await user.roles().detach([1]);

// Sync (returns { attached, detached, updated })
const changes = await user.roles().sync({ 1: { expires_at: 'soon' }, 2: {} });
await user.roles().syncWithoutDetaching([3]);
await user.roles().syncWithPivotValues([4, 5], { expires_at: 'shared' });

// Toggle existing rows off and missing rows on
await user.roles().toggle([2, 6]); // { attached: [6], detached: [2] }

// Update an attached pivot row
await user.roles().updateExistingPivot(1, { expires_at: 'extended' });

// Query pivot
const activeRoles = await user.roles()
  .wherePivot('expires_at', '>', new Date())
  .orderByPivot('expires_at')
  .get();

// Pivot rows are first-class models: read them off each related row
const [role] = await user.roles().getResults();
role.getRelation('pivot').getAttribute('expires_at'); // the Pivot model

// Use a custom pivot class for casts, events, timestamps, soft deletes
import { Pivot } from '@orchestr-sh/orchestr';

export class RoleUser extends Pivot {
  static casts = { expires_at: 'datetime' };
}

export class DetailedUser extends Ensemble {
  detailedRoles(): BelongsToMany<Role, DetailedUser> {
    return this.belongsToMany(Role, 'role_user').using(RoleUser).withTimestamps();
  }
}

// Custom accessor name instead of `pivot`
this.belongsToMany(Role, 'role_user').as('meta');

// Polymorphic many-to-many rows hydrate as MorphPivot, whose keyed writes
// always carry the morph type column
await post.tags().attach([1, 2]); // MorphToMany / MorphedByMany
```

### Through Relationships

```typescript
import { Ensemble, HasManyThrough, HasOneThrough, DynamicRelation } from '@orchestr-sh/orchestr';

export class Country extends Ensemble {
  @DynamicRelation
  posts(): HasManyThrough<Post, User, Country> {
    return this.hasManyThrough(Post, User);
    // posts join users on users.id = posts.user_id, filtered by users.country_id
  }

  @DynamicRelation
  topPost(): HasOneThrough<Post, User, Country> {
    return this.hasOneThrough(Post, User); // at most one related model
  }

  // The four keys are the walk: users.country_ref -> countries.code,
  // posts.author_id -> users.ref_id
  @DynamicRelation
  contributedPosts(): HasManyThrough<Post, User, Country> {
    return this.hasManyThrough(Post, User, 'country_ref', 'author_id', 'code', 'ref_id');
  }
}

const posts = await country.posts().getResults();
const countries = await Country.query().with('posts').get(); // one joined query, not one per country
const withPosts = await Country.query().has('posts').get(); // correlated existence check
const counted = await Country.query().withCount('posts').get(); // grouped over the join
```

A soft-deleting through model keeps its trashed rows out of the walk; `country.posts().withTrashedParents()` brings them back.

### Polymorphic Relationships

```typescript
import { Ensemble, MorphMany, MorphTo, DynamicRelation } from '@orchestr-sh/orchestr';

export class Post extends Ensemble {
  @DynamicRelation
  comments(): MorphMany<Comment, Post> {
    return this.morphMany(Comment, 'commentable');
  }
}

export class Video extends Ensemble {
  @DynamicRelation
  comments(): MorphMany<Comment, Video> {
    return this.morphMany(Comment, 'commentable');
  }
}

export class Comment extends Ensemble {
  @DynamicRelation
  commentable(): MorphTo<Post | Video> {
    return this.morphTo('commentable');
  }
}

// Use polymorphic relations
const post = await Post.find(1);
const comments = await post.comments;

const comment = await Comment.find(1);
const parent = await comment.commentable; // Returns Post or Video
```

### Relationship Existence Queries

Filter by whether a relation has rows, the way Eloquent's `has` family does. Each
condition runs as a correlated sub-select, so a filtered query is still one
statement however many rows it matches:

```typescript
// Only posts that have at least one comment
const posts = await Post.query().has('comments').get();

// Count conditions: >=, =, < with any number of rows (a bare number means `>= n`)
const popular = await Post.query().has('comments', '>=', 5).get();
const commented = await Post.query().has('comments', 2).get(); // two or more
const single = await Post.query().has('comments', '=', 1).get(); // exactly one

// Invert it
const silent = await Post.query().doesntHave('comments').get();

// Constrain the related query with a callback
const reviewed = await Post.query()
  .whereHas('comments', (query) => query.where('approved', true))
  .get();

// ...or by a plain column, without writing the closure
const approved = await Post.query().whereRelation('comments', 'approved', true).get();

// OR variants
await Post.query().where('title', '=', 'Hello').orHas('comments').get();
await Post.query().where('title', '=', 'Hello').orWhereHas('comments', (q) => q.where('spam', false)).get();
await Post.query().where('title', '=', 'Hello').orDoesntHave('comments').get();
await Post.query().where('title', '=', 'Hello').orWhereDoesntHave('comments').get();

// Nested paths nest one sub-select per step: users with posts that have comments
const chatty = await User.query().whereHas('posts.comments').get();
const quiet = await User.query().whereDoesntHave('posts.comments').get();

// Inverse relations by the related model itself
const mine = await Post.query().whereBelongsTo(user).get();
const ours = await Post.query().whereBelongsTo([user, teammate]).get();
```

`whereBelongsTo` takes a model or a list of models (or an `EnsembleCollection`),
resolves the relationship from the related class name, and compares the parent's
foreign key with the owner keys. Existence checks exclude soft-deleted related
rows and apply the related model's global scopes; `withTrashedRelations()` opts
those sub-selects back in.

A polymorphic inverse relation (`morphTo`) picks its table from each row's type
column, so it has no single sub-select to correlate and throws instead of
guessing. The same applies to relations whose parent and child share one table:
inside a correlated sub-select the alias the outer row needs does not exist yet.
Aggregates are unaffected by that, since they group by a key instead of
correlating.

### Relationship Aggregates

`withCount` and friends add one grouped query per relation and write the result
onto every model, so a page of a hundred models still costs one select:

```typescript
const posts = await Post.query().withCount('comments').get();
posts[0].getAttribute('comments_count'); // 12

// Column aggregates are named after relation, function and column
await Post.query().withSum('comments', 'votes').get(); // comments_sum_votes
await Post.query().withAvg('comments', 'votes').get(); // comments_avg_votes
await Post.query().withMin('comments', 'votes').get(); // comments_min_votes
await Post.query().withMax('comments', 'votes').get(); // comments_max_votes

// Existence as a boolean
await Post.query().withExists('comments').get(); // comments_exists: true | false

// Several relations at once
await User.query().withCount(['posts', 'comments']).get();

// Aliases, either in the name or as the value of the map
await Post.query().withCount('comments as total_comments').get();
await Post.query().withCount({ comments: 'total_comments' }).get();

// Constrain what is aggregated
await Post.query()
  .withCount({ 'comments as approved_count': (query) => query.where('approved', true) })
  .get();

// And on models or collections you already have, without a query per model
await post.loadCount('comments');
await post.loadSum('comments', 'votes');

const users = new EnsembleCollection(await User.query().get());
await users.loadCount(['posts', 'comments']); // one query per relation, not per user
```

Counts attach `0`, existence flags `false` and the column aggregates `null` when a
relation has no rows. Values land as ordinary attributes (`toObject()` includes
them) without marking the model dirty, so a later `save()` never tries to write a
computed column. Aggregates respect the related model's soft-delete scope and
global scopes; `withTrashedRelations()` lifts the soft-delete exclusion just as it
does for eager loads.

### One of Many

A model may own many rows yet want one of them - the newest, the oldest, the
biggest - as a has-one relation. Rank the group inside the relation itself:

```typescript
class User extends Ensemble {
  latestPost() {
    return this.hasOne(Post, 'user_id').latestOfMany(); // defaults to updated_at
  }

  firstPost() {
    return this.hasOne(Post, 'user_id').oldestOfMany('created_at');
  }

  biggestPost() {
    return this.hasOne(Post, 'user_id').ofMany('views', 'max');
  }

  // Narrow the candidates the winner is chosen from
  topApprovedPost() {
    return this.hasOne(Post, 'user_id').ofMany('views', 'max', (query) => query.where('approved', true));
  }

  // Convert an existing has-many, and cap each parent's rows without an aggregate
  orders() {
    return this.hasMany(Order, 'user_id');
  }

  firstOrder() {
    return this.orders().one(); // one row per parent, primary key order
  }

  recentOrders() {
    return this.orders().limit(3); // up to three per parent, in one statement
  }
}
```

Ties on the aggregate column are broken by the primary key (`max` ranks the
highest key, `min` the lowest), the same rule Eloquent applies. The ranking is a
`row_number() over (partition by ...)` sub-select embedded in the relation's own
query, so a direct read, a `with()` eager load, a `has()` existence check and a
`withCount()` aggregate all see exactly the winner rows and all cost one
statement however many parents are in play. Morph variants (`morphOne(...).latestOfMany()`)
partition by the key and type columns, keeping same-key parents of different
kinds apart.

### Default Models

`belongsTo`, `hasOne`, `morphOne` and the morph inverse can hand back an unsaved
model instead of `null` when the relation row is missing:

```typescript
class Post extends Ensemble {
  user() {
    return this.belongsTo(User, 'user_id').withDefault({ name: 'Guest Author' });
  }
}

const post = await Post.query().where('user_id', null).first();
await post.load('user');
post.user?.getAttribute('name'); // 'Guest Author' - an unsaved default, never a row
```

Defaults are built, never written: reads never insert, the instance carries
`exists = false` (so it stays distinguishable from a persisted row), it survives
serialization as the relation's nested object, and saving it creates a correctly
linked row. `withDefaultOneOfMany()` pairs a default with the latest-of-many
ranking, and `chaperoneWithDefault()` pairs a chaperoned inverse with one.

### Chaperoned Inverses

Mark a `BelongsTo` (or a `MorphTo`) as a chaperone and the relation keeps the
child's link looked-after across the declaring model's lifecycle:

```typescript
class Comment extends Ensemble {
  post() {
    return this.belongsTo(Post, 'post_id').chaperone(); // touches the owner's updated_at
  }

  author() {
    return this.belongsTo(User, 'author_id').chaperone(['last_activity_at']); // custom columns
  }

  imageable() {
    return this.morphTo('imageable').chaperone(); // resolves the owner table per row
  }
}
```

When a comment saves, its owner row's configured touch columns are stamped; when
it deletes, the child's owner reference is nulled - in the table and in memory -
so a soft-deleted row stops pinning its owner. Both writes are plain query-builder
updates, so no owner lifecycle runs: a chain of chaperones cannot loop. The hooks
register when the relation is first resolved, and `chaperone()` optionally takes
the touch column or columns to use instead of the owner's `updated_at`.

## @DynamicRelation Decorator

The `@DynamicRelation` decorator enables dual-mode access to relationships:

```typescript
export class User extends Ensemble {
  @DynamicRelation
  posts(): HasMany<Post, User> {
    return this.hasMany(Post);
  }
}

const user = await User.find(1);

// Method syntax (returns query builder)
const query = user.posts();
const recentPosts = await query.where('created_at', '>', yesterday).get();

// Property syntax (returns results directly)
const allPosts = await user.posts;
```

Without `@DynamicRelation`, you must always call the method: `user.posts().get()`.

## Pagination

Paginators live on the Ensemble query builder (`DB.table(...)` has only `forPage(offset, limit)`). Note the argument order: page comes second, and everything Laravel would pull from the current request is passed explicitly through an options object.

```typescript
// paginate(perPage = 15, page = 1, columns = ['*'], options: { path, query, pageName, fragment, onEachSide })
const page = await Post.query().orderBy('id').paginate(15, 2, ['*'], { path: '/posts' });

page.items; // Collection<Post> of the current window
page.total; // 47 - a COUNT(*) runs alongside (skipped entirely when there is nothing to count)
page.lastPage;
page.currentPage;
page.hasMorePages();
page.nextPageUrl(); // '/posts?page=3'
page.links(); // [{ url: '/posts?page=1', label: '&laquo; Previous', active: false }, ..., spacer entries with url: null]
page.appends({ sort: 'title' }); // keep extra query params on every generated link
```

- `paginate(perPage?, page?, columns?, options?)` returns a `LengthAwarePaginator` - total, last page, numbered links.
- `simplePaginate(perPage?, page?, columns?, options?)` returns a `Paginator` - one `LIMIT perPage + 1` query, no count, previous/next links only.
- `cursorPaginate(perPage?, cursor?, columns?, options?)` returns a `CursorPaginator` - stable keyset pagination; pass the `nextCursor()`/`previousCursor()` value (or the raw `?cursor=` string from a request) to walk forward or back. Ordering falls back to the model's primary key when the query has none.

Every paginator serialises to the Laravel-shaped JSON keys through `toArray()`/`toJson()`, so returning one from a route handler just works:

```typescript
// Length-aware: current_page, data, first_page_url, from, last_page, last_page_url,
// links, next_page_url, path, per_page, prev_page_url, to, total
Route.get('/posts', async () => Post.query().paginate(15));
```

```typescript
// Simple: no totals - current_page, data, from, to, next_page_url, prev_page_url, ...
const page = await Post.query().simplePaginate(15);

// Cursor: data, links: { first, last, prev, next }, path, per_page - walk it like:
let cursor = null;
const titles: string[] = [];
do {
  const page = await Post.query().orderBy('created_at').cursorPaginate(4, cursor);
  titles.push(...page.data.map((post) => post.getAttribute('title')));
  cursor = page.nextCursor();
} while (cursor !== null);
```

Cursors are base64url-encoded JSON carrying the point's column values, the ordering index, and travel direction; malformed or stale cursors throw `InvalidCursorException`. Set the query-string name with `{ cursorName: 'after' }`.

Link generation has no ambient request object - register a resolver once and all paginators pick up the current path and query string (otherwise they fall back to `/`):

```typescript
import { resolveCurrentRequestUsing } from '@orchestr-sh/orchestr';

resolveCurrentRequestUsing(() => ({
  path: '/posts',
  query: { filter: 'active' },
}));

const page = await Post.query().paginate(10);
page.nextPageUrl(); // '/posts?filter=active&page=2'
page.withQueryString(); // opt into the live request query on generated links
```

The paginator classes (`LengthAwarePaginator`, `Paginator`, `CursorPaginator`, `Cursor`, `UrlWindow`) are exported and directly constructible when you need to paginate a plain array or a hand-built result set.

## Migrations

Laravel-style migrations with a fluent Schema builder.

```bash
# Create a migration (bare stub; --create makes a Schema::create stub, --table makes a Schema::table stub)
npx orchestr make:migration create_users_table --create --table=users

# Run migrations
npx orchestr migrate

# Run each migration in its own batch, so it can be rolled back on its own
npx orchestr migrate --step

# Seed the database once the migrations have run
npx orchestr migrate --seed

# Run migrations against a production database
npx orchestr migrate --force

# Preview the SQL without touching the database
npx orchestr migrate --pretend

# Create only the migrations tracking table
npx orchestr migrate:install

# Rollback last batch
npx orchestr migrate:rollback

# Rollback all migrations
npx orchestr migrate:reset

# Drop all tables and re-run migrations (fresh start)
npx orchestr migrate:fresh

# Rollback and re-run all migrations (uses migration tracking)
npx orchestr migrate:refresh

# Check migration status
npx orchestr migrate:status
```

> **Note:** `migrate:fresh` drops all tables in the database and re-runs all migrations from scratch, giving you a completely clean slate. Use this for development/testing when you want to start over. `migrate:refresh` is more conservative—it only rolls back and re-runs migrations that the framework knows about. `migrate:reset` rolls back migrations without re-running them.

### Creating Tables

```typescript
import { Migration, Schema } from '@orchestr-sh/orchestr';

export default class extends Migration {
  async up(schema: Schema): Promise<void> {
    await schema.create('users', (table) => {
      table.id();
      table.string('name');
      table.string('email').unique();
      table.string('password');
      table.rememberToken();
      table.timestamps();
    });
  }

  async down(schema: Schema): Promise<void> {
    await schema.dropIfExists('users');
  }
}
```

### Column Types

```typescript
table.id()                          // Auto-incrementing big integer primary key
table.increments('id')              // Auto-incrementing integer primary key
table.tinyIncrements('id')          // 1-byte counter
table.smallIncrements('id')         // 2-byte counter
table.mediumIncrements('id')        // 3-byte counter (MySQL MEDIUMINT)
table.bigIncrements('id')           // Auto-incrementing big integer primary key
table.char('code', 8)               // CHAR
table.string('name', 255)           // VARCHAR
table.tinyText('note')              // TINYTEXT / text
table.text('bio')                   // TEXT
table.mediumText('body')            // MEDIUMTEXT
table.longText('payload')           // LONGTEXT
table.integer('votes')              // INTEGER
table.mediumInteger('mid')          // MEDIUMINT (MySQL) / INTEGER
table.bigInteger('amount')          // BIGINT
table.unsignedInteger('n')          // Unsigned integer family:
table.unsignedTinyInteger('n')      //   tiny / small / medium / big variants
table.unsignedBigInteger('user_id') // UNSIGNED BIGINT
table.decimal('price', 8, 2)        // DECIMAL
table.float('ratio')                // FLOAT
table.double('wide')                // DOUBLE
table.boolean('active')             // BOOLEAN
table.date('birth_date')            // DATE
table.datetime('published_at')      // DATETIME
table.dateTimeTz('closed_at')       // DATETIME with time zone
table.time('opens_at')              // TIME
table.timeTz('closes_at')           // TIME with time zone
table.timestamp('created_at')       // TIMESTAMP
table.timestampTz('seen_at')        // TIMESTAMP with time zone
table.timestamps()                  // created_at & updated_at
table.timestampsTz()                // the same pair, timezone-carrying
table.nullableTimestamps()          // alias of timestamps()
table.year('founded')               // YEAR (MySQL) / integer
table.json('metadata')              // JSON
table.jsonb('config')               // JSONB (PostgreSQL)
table.binary('blob')                // BLOB / BYTEA
table.uuid('identifier')            // UUID
table.ulid('sort_key')              // CHAR(26) / VARCHAR(26)
table.ipAddress('visitor')          // VARCHAR(45) / inet
table.macAddress('device')          // VARCHAR(17) / macaddr
table.set('flags', ['a', 'b'])      // MySQL SET (other drivers refuse)
table.enum('status', ['draft', 'published'])
table.geometry('point', 'point', 4326) // spatial column with subtype + SRID
table.geography('area')             // geography, defaulting to WGS 84
table.computed('size', 'w * h')     // refuse-with-advice; use virtualAs/storedAs
table.rawColumn('rank', 'INTEGER GENERATED ALWAYS AS (votes * 2) STORED')
```

### Column Modifiers

```typescript
table.string('email').nullable()
table.string('email').unique()
table.string('email').default('guest@example.com')
table.integer('votes').unsigned()
table.integer('votes').autoIncrement()
table.string('email').index()
table.text('body').fullText()                 // full-text key over the column
table.geometry('point').spatialIndex()        // spatial key over the column
table.integer('votes').default(0)
table.timestamp('created_at').default(raw('CURRENT_TIMESTAMP'))
table.string('name').comment('display name')  // MySQL inline, Postgres COMMENT ON COLUMN
table.string('code').charset('utf8mb4')       // MySQL column character set
table.string('tag').collation('RTRIM')        // SQLite/MySQL/Postgres collation
table.string('handle').invisible()            // MySQL invisible column
table.integer('total').storedAs('price * qty')   // generated, persisted
table.string('slug').virtualAs('lower(name)')    // generated, computed on read
table.integer('counter').generatedAs('START WITH 100', true) // Postgres identity
table.string('city').after('country')         // MySQL column placement
table.string('first').first()                 // MySQL place first
```

Default values are escaped by the grammar, so a value containing a quote is safe.
Raw SQL is only emitted when it is explicitly wrapped: `raw('CURRENT_TIMESTAMP')`.
Each grammar applies its modifiers in its own documented order (MySQL:
`CHARACTER SET`/`COLLATE`/`AS (...)`/`NULL`/`DEFAULT`/`INVISIBLE`/counter/
`COMMENT`/`AFTER`; PostgreSQL: `COLLATE`/`NULL`/`DEFAULT`/generated/identity;
SQLite: `NULL`/`DEFAULT`/`COLLATE`/generated/counter), and modifiers a dialect
does not speak compile away instead of emitting invalid SQL.

### Foreign Keys

```typescript
// Declare the column and its constraint in one step.
table.foreignId('user_id').constrained().cascadeOnDelete();

// Identifier-keyed parents get matching columns.
table.foreignUuid('author_id').constrained('users', 'id');
table.foreignUlid('token_id').constrained('tokens', 'ulid');

// Or point it at a model: creates `user_id` referencing `users.id`,
// picking uuid/ulid columns from the model's key type.
table.foreignIdFor(User);
table.foreignUuidFor(Document);
table.foreignUlidFor(Token);

// The long form still works.
table.bigInteger('user_id').unsigned();
table.foreign('user_id').references('id').on('users').onDelete('cascade');
```

### Polymorphic Columns

```typescript
table.morphs('commentable');        // commentable_type + commentable_id + index
table.nullableMorphs('authorable'); // the same pair, nullable
table.numericMorphs('owner');       // explicit key families:
table.uuidMorphs('subject');        //   numeric (bigInteger), uuid, ulid
table.nullableUlidMorphs('actor');  //   plus nullable variants of each
```

### Modifying and Dropping Things

```typescript
await schema.table('users', (table) => {
  table.string('name', 100).nullable().change();  // redefine a column
  table.renameColumn('login', 'username');
  table.dropColumn('tmp');
  table.dropIndex(['name']);                     // or dropIndex('users_name_index')
  table.dropUnique(['email']);
  table.dropFullText(['body']);
  table.dropSpatialIndex(['point']);
  table.dropForeign(['user_id']);
  table.dropConstrainedForeignId('user_id');     // constraint first, then column
  table.dropConstrainedForeignIdFor(User);
  table.dropPrimary();
  table.renameIndex('users_name_index', 'users_handle_index');
  table.dropTimestamps();
  table.dropTimestampsTz();
  table.dropSoftDeletes();
  table.dropSoftDeletesTz();
  table.dropRememberToken();
  table.dropMorphs('commentable');               // the pair and its index
});

// Table operations also live on the blueprint.
await schema.create('scratch', (table) => {
  table.id();
  table.temporary();          // CREATE TEMPORARY TABLE
  table.charset('utf8mb4');   // MySQL table options
  table.engine('InnoDB');
});
```

`change()` compiles wherever the driver supports redefining a column in place
(PostgreSQL and MySQL). Elsewhere it fails with a clear error rather than
emitting SQL the driver would reject, as do dropping a primary key or a foreign
key on SQLite. Every blueprint also answers `toSql(grammar)` with the exact
statements `build()` will run, and `getState()` with a snapshot of the columns,
commands, keys and flags behind them.

### Switching Foreign Keys Off

```typescript
await schema.withoutForeignKeyConstraints(async () => {
  await schema.dropIfExists('posts');
  await schema.dropIfExists('users');
});
```

Constraints are restored even if the callback throws. Dialects without a session
switch (PostgreSQL) simply run the statements, which is why a PostgreSQL
`DROP TABLE` cascades.

### Per-driver Grammars

Every dialect decision - column types, auto-increment syntax, default literals,
identifier quoting, index and foreign key placement, and the catalog queries
behind `hasTable()`/`hasColumn()` - lives in a schema grammar
(`SqliteSchemaGrammar`, `PostgresSchemaGrammar`, `MySqlSchemaGrammar`,
`MariaDbSchemaGrammar`), resolved from the connection's configured driver.
Adding a driver means adding a grammar, not editing the builder.

### Vector Similarity Search

pgvector-style search mirrors Laravel 13's vector surface. On the schema side,
PostgreSQL installs the extension and declares sized vector columns with an HNSW
index; MariaDB gets its own `VECTOR INDEX ... DISTANCE=cosine` form:

```typescript
await schema.ensureVectorExtensionExists(); // PostgreSQL only; fails clearly elsewhere

await schema.create('posts', (table) => {
  table.id();
  table.string('title');
  table.vector('embedding', 1536);
  table.vectorIndex('embedding');
});
```

On the query side, vectors are numbers (arrays or collections) and always bind
as parameters - never interpolated:

```typescript
const similar = await DB.table('posts')
  .whereVectorSimilarTo('embedding', [0.1, 0.2, 0.3], 0.8) // filter + nearest-first
  .selectVectorDistance('embedding', [0.1, 0.2, 0.3], 'distance')
  .get();

await DB.table('posts').whereVectorDistanceLessThan('embedding', vector, 0.25).get();
await DB.table('posts').orWhereVectorDistanceLessThan('embedding', vector, 0.25).get();
await DB.table('posts').orderByVectorDistance('embedding', vector).get();
```

`PostgresGrammar` compiles the cosine-distance operator (`<=>`) and
`MariaDbGrammar` compiles `vec_distance_cosine()`; every other driver throws
before it can emit invalid SQL.

A string instead of a vector is embedded through the container's
`EmbeddingResolver` contract (`app.singleton('embeddings', () => new MyResolver())`
returning `number[]` or a promise of one). The framework ships no AI provider:
with nothing bound, string vectors fail with a message that says what to bind.
Async resolvers settle when the query executes - or ahead of time via
`await builder.resolveVectors()`, after which `getBindings()` reflects the
materialised vectors.

## Seeders

Populate your database with test or initial data.

```bash
# Create a seeder
npx orchestr make:seeder UserSeeder

# Run all seeders (runs DatabaseSeeder)
npx orchestr db:seed

# Run a specific seeder
npx orchestr db:seed --class=UserSeeder
```

### Creating Seeders

```typescript
import { Seeder } from '@orchestr-sh/orchestr';

export default class UserSeeder extends Seeder {
  async run(): Promise<void> {
    await this.connection?.table('users').insert([
      { name: 'John Doe', email: 'john@example.com' },
      { name: 'Jane Smith', email: 'jane@example.com' },
    ]);
  }
}
```

### DatabaseSeeder Pattern

```typescript
import { Seeder } from '@orchestr-sh/orchestr';
import UserSeeder from './UserSeeder';
import PostSeeder from './PostSeeder';

export default class DatabaseSeeder extends Seeder {
  async run(): Promise<void> {
    await this.call(UserSeeder);
    await this.call(PostSeeder);

    // Or call multiple seeders at once
    await this.callMany([UserSeeder, PostSeeder]);
  }
}
```

## Model Factories

Factories generate model attributes for tests and seeders so you never hand-build records again. A factory is a class extending `Factory<TModel>` with a `definition()` method; `registerFactory(UserFactory)` pairs the model and factory by convention (`User` -> `UserFactory`), which lets every model call `User.factory()`.

```typescript
import { Ensemble, Factory, fake, registerFactory } from '@orchestr-sh/orchestr';

export class User extends Ensemble {
  static fillable = ['name', 'email'];

  posts() {
    return this.hasMany(Post, 'user_id');
  }
}

export class UserFactory extends Factory<User> {
  static model = User;

  definition() {
    return {
      name: fake('name.fullName'),
      email: fake('internet.email'),
    };
  }

  // State transformations, callable like admin()
  admin() {
    return this.state({ admin: true });
  }
}

registerFactory(UserFactory);
```

### Creating Models

```typescript
const user = await User.factory().make(); // unsaved model with generated attributes
await User.factory().create(); // persisted model
const users = await User.factory().count(3).create(); // three persisted models

await User.factory().state({ admin: true }).create(); // state override
await User.factory().make({ name: 'Ada' }); // attributes passed inline
await User.factory().admin().create(); // named state method

// Sequences cycle values deterministically, one per record
await User.factory()
  .count(4)
  .sequence([{ admin: true }, { admin: false }])
  .create();

// Plain attribute records, no model instances
const attributes = await User.factory().raw();

// Bulk helpers
await User.factory().makeMany(2); // two unsaved models
await User.factory().createMany([{ name: 'A' }, { name: 'B' }]); // per-record states

// Global helper, same resolution convention
await factory(User, 3).create();

// Models whose factory breaks the convention override newFactory()
class Page extends Ensemble {
  static newFactory() {
    return new CustomPageFactory();
  }
}
```

Mass assignment protection is disabled for factory-built attributes, just like Laravel.

### Relationships

```typescript
// has() creates children around each parent (Post -> posts guessed by convention)
const user = await User.factory().has(Post.factory().count(2)).create();

// Explicit count and relationship name also supported
await User.factory().has(Post.factory(), 3, 'posts').create();

// for() wires the child to a belongsTo parent...
const posts = await Post.factory().count(3).for(User.factory().state({ name: 'Jessica' })).create();

// ...including existing model instances, shared across all records
const posts = await Post.factory().count(3).for(existingUser).create();

// Relationship factories can also be embedded in definitions
class PostFactory extends Factory<Post> {
  static model = Post;

  definition() {
    return {
      user_id: User.factory(), // created, its key stored in user_id
      title: fake('lorem.sentence'),
    };
  }
}
```

### Callbacks

```typescript
class UserFactory extends Factory<User> {
  static model = User;

  configure(): this {
    return this
      .afterMaking((user) => {
        /* runs on built models, before saving */
      })
      .afterCreating(async (user) => {
        /* runs after the user (and its has() children) are persisted */
      });
  }
}

// Global hooks for every factory, optionally scoped to one model class
Factory.configure((config) => {
  config.afterCreating((user) => audit(user), User);
});
```

### Faker

`fake()` reads from `@faker-js/faker`, an **optional peer dependency**:

```bash
npm install @faker-js/faker --save-dev
```

Factories load the generator automatically before evaluating a definition. Definitions that never call `fake()` work without the package installed, and calling `fake()` without it throws a clear installation message rather than returning random data. Use `await Fake.load()` when calling `fake()` outside of a factory.

For deterministic tests without Faker - or with a pinned seed - substitute a provider behind the `Fake` adapter:

```typescript
Fake.use({
  name: { fullName: () => 'Ada Lovelace' },
  internet: { email: () => 'ada@example.com' },
});

// With real Faker installed:
Fake.seed(1234);
await Fake.load();
```

## Events and Listeners

Laravel-style event system with async-aware dispatch, queued listeners,
subscribers, and automatic discovery.

### Creating Events

Events are simple classes that hold data about something that happened in your application.

```typescript
import { Event } from '@orchestr-sh/orchestr';

export class UserRegistered extends Event {
  constructor(public readonly user: User) {
    super();
  }
}

// Create via command
npx orchestr make:event UserRegistered
```

### Creating Listeners

Listeners handle events with a `handle` method. Async listeners are fully
supported - the dispatcher awaits each one in registration order.

```typescript
export class SendWelcomeEmail {
  handle(event: UserRegistered): void {
    // Send welcome email to event.user
  }
}

// Create via command
npx orchestr make:listener SendWelcomeEmail --event=UserRegistered
npx orchestr make:listener ProcessOrder --queued  // For queued listeners
```

### Registering Events and Listeners

Register in your `EventServiceProvider`:

```typescript
import { EventServiceProvider } from '@orchestr-sh/orchestr';

export class AppEventServiceProvider extends EventServiceProvider {
  protected listen = {
    'UserRegistered': [
      'SendWelcomeEmail',
      'CreateUserProfile',
    ],
    'OrderPlaced': 'SendOrderConfirmation',
  };
}
```

Or use the Event facade to register listeners dynamically. Note the two `Event` names: the **base class** for your event definitions comes from the main entry, while `listen`/`dispatch`/`fake`/assertions live on the **facade** (here aliased as `Event`):

```typescript
import { EventFacade as Event } from '@orchestr-sh/orchestr';
// ...or equivalently: import { Event } from '@orchestr-sh/orchestr/Facades';

// Class-based listener
Event.listen(UserRegistered, SendWelcomeEmail);

// Closure listener
Event.listen(UserRegistered, (event) => {
  console.log(`User registered: ${event.user.email}`);
});

// Multiple events
Event.listen(['UserRegistered', 'UserUpdated'], LogUserActivity);

// Wildcard listeners
Event.listen('user.*', (event) => {
  // Handles user.registered, user.updated, etc.
});

// Queued listener - pushed to the queue instead of running inline
Event.listen(UserRegistered, SendWelcomeEmail, true);
```

### Dispatching Events

`dispatch()` and `until()` are async: every listener is awaited in
registration order (direct listeners first, then wildcard listeners) before
the returned promise resolves.

```typescript
import { EventFacade as Event } from '@orchestr-sh/orchestr';

// Dispatch via facade
await Event.dispatch(new UserRegistered(user));

// Static dispatch on the event class itself (from the Dispatchable mixin)
await UserRegistered.dispatch(user);
// Beware: Event.dispatch on the abstract base class would construct a bare
// Event - always dispatch your concrete subclass, via the facade or
// ConcreteEvent.dispatch(...).

// Conditional dispatch
await UserRegistered.dispatchIf(user.isActive, user);
await UserRegistered.dispatchUnless(user.isAdmin, user);

// Dispatch until first non-null response (halting)
const result = await UserRegistered.until(user);
if (result === false) {
  // Listener vetoed the operation
}

// Queue events for later
Event.push('user.registered', [user]);
await Event.flush('user.registered'); // Dispatch all queued
```

### Queued Listeners

Listeners marked with the `ShouldQueue` contract - or registered with the
third `queued` argument - are pushed onto the queue as `CallQueuedListener`
jobs instead of running inline. The event and listener class name are
serialized into the job payload and restored by the worker. Because
TypeScript erases interfaces, mark the listener at runtime (the `queued`
property, or queue configuration properties like `queue`/`tries`):

```typescript
import { ShouldQueue } from '@orchestr-sh/orchestr';

export class SendWelcomeEmail implements ShouldQueue {
  public readonly queued = true; // runtime marker for the dispatcher
  public connection = 'redis';   // optional queue configuration
  public queue = 'emails';
  public tries = 3;

  async handle(event: UserRegistered): Promise<void> {
    // Runs inside a queue worker, not the request
  }
}
```

Queued listeners contribute no inline response: they never halt a halting
dispatch and `until()` skips them.

### Dispatching After Commit

Events implementing `ShouldDispatchAfterCommit` (carrying the runtime marker
property) wait for the active database transaction to commit before their
listeners run. Queued listeners can opt in to the same behavior with
`ShouldQueueAfterCommit` (`queued` + `afterCommit` markers) so the job is
only pushed once the data behind it is durable:

```typescript
class UserRegistered extends Event implements ShouldDispatchAfterCommit {
  public readonly shouldDispatchAfterCommit = true;
}

// Inside a connection transaction - DB.connection().transaction(async (trx) => { ... }):
// nothing fires until commit(), and a rollback discards the deferred dispatch entirely.
await UserRegistered.dispatch(user);
```

### Event Subscribers

Subscribers listen to multiple events in a single class:

```typescript
import { Dispatcher, type EventSubscriber } from '@orchestr-sh/orchestr';

export class UserEventSubscriber implements EventSubscriber {
  subscribe(events: Dispatcher): void {
    events.listen('UserRegistered', this.onRegistered.bind(this));
    events.listen('UserUpdated', this.onUpdated.bind(this));
    events.listen('user.*', this.logActivity.bind(this));
  }

  onRegistered(event: UserRegistered): void {
    // Handle registration
  }

  onUpdated(event: UserUpdated): void {
    // Handle update
  }

  logActivity(event: any): void {
    // Log any user activity
  }
}

// Register in EventServiceProvider
protected subscribe = [
  'UserEventSubscriber',
];
```

### Model Events

Ensemble models automatically dispatch lifecycle events. `save()`, `delete()`,
`restore()`, and `forceDelete()` await the dispatcher, so async listeners
complete - and a `false` response halts the operation - before the lifecycle
continues:

```typescript
import { EventFacade as Event, ModelCreated, ModelDeleting } from '@orchestr-sh/orchestr';

// Listen to model events
Event.listen(ModelCreated, (event) => {
  console.log('Model created:', event.model);
});

Event.listen(ModelDeleting, (event) => {
  // Prevent deletion by returning false
  if (event.model.getAttribute('isProtected')) {
    return false;
  }
});

// Wildcards work on the dispatched event NAME. Model events all dispatch
// under their class names (ModelSaved, ModelDeleting, ...), so 'Model*'
// catches every model's lifecycle; discriminate per model in the listener:
Event.listen('Model*', (event) => {
  if (event.model instanceof User) {
    // ...only User lifecycle events
  }
});
```

Available model events:
- `ModelRetrieved` - After a model is retrieved from database
- `ModelCreating` - Before a model is created (can halt)
- `ModelCreated` - After a model is created
- `ModelUpdating` - Before a model is updated (can halt)
- `ModelUpdated` - After a model is updated
- `ModelSaving` - Before a model is saved (can halt)
- `ModelSaved` - After a model is saved
- `ModelDeleting` - Before a model is deleted (can halt)
- `ModelDeleted` - After a model is deleted
- `ModelSoftDeleting` / `ModelSoftDeleted` - Around a soft delete (soft-deleting models)
- `ModelRestoring` / `ModelRestored` - Before (can halt) / after a trashed model is restored
- `ModelForceDeleting` / `ModelForceDeleted` - Before (can halt) / after a hard delete

All of these fire. The core `Model*` classes are exported from `@orchestr-sh/orchestr`; every event above can additionally be matched by its name string, e.g. `Event.listen('ModelRestored', ...)` - or handled through observer hooks (`restoring`, `restored`, `forceDeleting`, `forceDeleted`), which cover them all.

The partial writes fire the update pair around the statement they run: `increment()`, `decrement()` and `touch()` dispatch `ModelUpdating` (which can halt them) and `ModelUpdated`, but not `ModelSaving`/`ModelSaved` - a column that moved by two and a row whose clock was stamped are updates, not saves. `withoutEvents()` silences both the observers and the dispatcher for the model it is called on, which is what a backfill wants: the rows change and nobody is notified.

### Testing Events

Use `Event.fake()` to test event dispatching. The fake mirrors the async
dispatcher, so await your code under test as usual; no listener ever runs:

```typescript
import { EventFacade as Event } from '@orchestr-sh/orchestr';

// Fake all events
Event.fake();

// Your code that dispatches events
await userService.register(userData);

// Assert events were dispatched
Event.assertDispatched(UserRegistered);
Event.assertDispatched(UserRegistered, (event) => {
  return event.user.email === 'test@example.com';
});
Event.assertDispatchedTimes(UserRegistered, 2);
Event.assertNotDispatched(UserDeleted);
Event.assertNothingDispatched();

// Fake specific events only
Event.fake([UserRegistered, OrderPlaced]);

// Fake all except specific events
Event.fakeExcept([UserDeleted]);

// Scoped faking
const [result, fake] = await Event.fakeFor(async (fake) => {
  await someService.createUser();
  return 'done';
});
fake.assertDispatched(UserRegistered);

// Queued-listener assertions: record which dispatches the real dispatcher
// would have routed to the queue
const fake = Event.fake();
fake.listen(UserRegistered, SendWelcomeEmail, true);
await UserRegistered.dispatch(user);
fake.assertDispatchedToQueue(UserRegistered);
fake.assertNotDispatchedToQueue(UserDeleted);
```

### Console Commands

```bash
# Create event
orchestr make:event UserRegistered
orchestr make:event OrderPlaced

# Create listener
orchestr make:listener SendWelcomeEmail
orchestr make:listener SendWelcomeEmail --event=UserRegistered
orchestr make:listener ProcessOrder --queued

# Create controller
orchestr make:controller UserController
orchestr make:controller Api/UserController --path=app/Http/Controllers

# Create a model with its matching migration, factory, and seeder
orchestr make:model Post --migration --factory --seed

# Create the everyday artefacts; existing files are kept unless --force
orchestr make:request StorePostRequest
orchestr make:policy PostPolicy --model=Post
orchestr make:resource PostResource
```

## Console Kernel

Commands use Laravel-style signatures parsed into arguments and options by the kernel:

```typescript
import { Command, CommandOptions } from '@orchestr-sh/orchestr';

export class MakeModelCommand extends Command {
  signature = 'make:model {name} {--m|migration} {--f|factory} {--all}';
  description = 'Create a new model';

  async handle(args: string[], options: CommandOptions): Promise<void> {
    const name = this.argument('name'); // or args[0]
    if (this.option('migration')) {
      // ...
    }

    this.success(`Model created: ${name}`);
    const overwrite = await this.confirm('Overwrite existing file?'); // defaults when non-interactive
  }
}
```

**Signature grammar**

| Token | Meaning |
| ----- | ------- |
| `{name}` | Required argument |
| `{name?}` | Optional argument |
| `{name=default}` | Argument with a default value |
| `{names*}` / `{names*=a,b}` | Array argument (collects remaining tokens), optional defaults |
| `{--all}` | Boolean flag (default `false`) |
| `{--m\|migration}` | Option with shortcut `-m` / `--migration` |
| `{--env=production}` | Value option with default; `{--env=}` defaults to null |
| `{name : Description}` | Description shown by `help` |

**Kernel behaviour**

- Validation: missing required arguments or stray positional arguments print an error with the usage line and exit non-zero. Undeclared `--options` keep passing through untouched.
- Global flags: `orchestr list`, `orchestr help <command>`, `--help`/`-h`, `--quiet`/`-q`, `--no-interaction`/`-n`, and `-v`/`-vv`/`-vvv` verbosity (stack traces at `-vv`).
- Discovery: commands in `app/Console/Commands` are imported at boot, instantiated through the container (so constructor injection works), and may override framework commands by name. Framework built-ins come from the manifest in `orchestr/Console/Commands`.
- Destructive gating: `Command::confirmToProceed(options)` backs the shared `--force` rule - interactive sessions get a confirmation prompt, non-interactive sessions refuse until `--force` is passed (`db:wipe`, `key:generate` overwriting a key, `storage:link` replacing a foreign path).

**Output & prompts**

Every command writes through a shared `OutputStyle` (`info`, `success`, `warning`, `error`, `comment`, `question`, `line`, `newLine`, `table`, `progress`, `spin`). Colour follows the `NO_COLOR` / `FORCE_COLOR` environment variables and falls back to plain text on non-TTY output. Prompts (`ask`, `secret`, `confirm`, `choice`, `anticipate`) are built on `node:readline` and resolve to their defaults whenever the session is non-interactive, so automation never hangs.

## Controllers

Create a new controller with the CLI:

```bash
npx orchestr make:controller UserController
npx orchestr make:controller Api/UserController --path=app/Http/Controllers  # Custom path
```

The command creates a controller class extending the base `Controller` and creates `app/Http/Controllers/Controller.ts` if it does not exist.

```typescript
import { Controller, Injectable, ValidateRequest } from '@orchestr-sh/orchestr';

@Injectable()
export class UserController extends Controller {
  constructor(private service: UserService) {
    super();
  }

  @ValidateRequest()
  async index(req: GetUsersRequest, res: any) {
    const users = await User.query().with('posts').get();
    return res.json({ data: users });
  }

  async show(req: any, res: any) {
    const user = await User.find(req.routeParam('id'));
    if (!user) return res.status(404).json({ error: 'Not found' });
    return res.json({ data: user });
  }
}

// Register route
Route.get('/users', [UserController, 'index']);
Route.get('/users/:id', [UserController, 'show']);
```

## FormRequest Validation

```typescript
import { FormRequest, ValidationRules } from '@orchestr-sh/orchestr';

export class StoreUserRequest extends FormRequest {
  protected authorize(): boolean {
    return true; // Add authorization logic
  }

  protected rules(): ValidationRules {
    return {
      name: 'required|string|min:3',
      email: 'required|email',
      password: 'required|min:8',
    };
  }
}

// Use with @ValidateRequest decorator
@Injectable()
export class UserController extends Controller {
  @ValidateRequest()
  async store(req: StoreUserRequest, res: any) {
    const validated = req.validated();
    const user = await User.create(validated);
    return res.status(201).json({ data: user });
  }
}
```

## Route Model Binding

Controller actions receive their arguments resolved by the shared `RouteResolver`
(`design:paramtypes` metadata plus parameter-name reflection). Decorate an action
with `@Action()` (or `@ValidateRequest()` when it takes a `FormRequest`) so
TypeScript emits the metadata; parameters are then resolved in any order:

- `Request` / `Response` - the current request/response objects
- `FormRequest` subclasses - instantiated and validated (422/403 responses preserved)
- Route parameters by name - raw strings, or resolved models once bound
- Ensemble models type-hinted with a matching parameter name - implicit binding
- Container-resolvable services

```typescript
import { Controller, Injectable, Action, Request, Response } from '@orchestr-sh/orchestr';

@Injectable()
export class UserController extends Controller {
  @Action()
  async show(request: Request, user: User) {
    // GET /users/1 => user is a User instance loaded by primary key
    return { name: user.getAttribute('name') };
  }
}

Route.get('/users/:user', [UserController, 'show']);
```

Missing models throw `ModelNotFoundException`, which the exception handler renders as a 404.

```typescript
// Explicit bindings
Route.bind('token', (value) => ApiToken.findByValue(value));
Route.model('page', Page); // GET /pages/:page => resolved by Page's route key

// Custom route key used by implicit binding
export class Page extends Ensemble {
  getRouteKeyName(): string {
    return 'slug';
  }
}

// Scoped bindings: constrain the child binding by its parent
Route.get('/users/:user/posts/:post', [PostController, 'show']).scopeBindings();
// ...or for a whole group
Route.group({ prefix: 'api' }, () => {
  Route.scopeBindings();
  Route.get('/users/:user/posts/:post', [PostController, 'show']);
});
```

String actions (`'UserController@show'`) resolve the controller from the container,
so `'UserController'` must be bound (e.g. `app.bind('UserController', UserController)`).
Once bound, `request.route('user')`, `request.routeParam('user')` and the matched
`route.parameters` all return the same resolved value, and `request.route()` returns
the matched `Route` instance.

## Routing

### Parameters & constraints

Parameters use the `:name` syntax. Append `?` to make a segment optional, and
constrain values with `where()` (per route) or `pattern()` (global, honoured by
routes compiled before *and* after registration):

```typescript
Route.get('/users/:id?', () => {}); // matches /users and /users/1

Route.get('/users/:id', showUser).where('id', '\\d+'); // /users/abc never matches
Route.where('id', '\\d+'); // shorthand: constrains the most recently registered route

Route.get('/pages/:slug', showPage); // Route.pattern() applies too
Route.pattern('slug', '[a-z\\-]+'); // global constraint by parameter name
```

Matching normalizes trailing slashes (`/users/` === `/users`) and bound
parameter values are URL-decoded.

### Named routes & URL generation

```typescript
const user = Route.get('/users/:id', showUser);
Route.name('users.show', user);

Route.url('users.show', { id: 1 }); // '/users/1'
Route.url('users.show', { id: 1, page: 2 }); // '/users/1?page=2' - unused params become the query string
route('users.show', { id: 1 }); // global helper, resolves the router from the container
```

Route models (anything with `getRouteKey()`) and scalars work as parameter
values too: `route('users.show', user)` or `route('users.show', 1)`. Groups can
prefix names and pin hosts; generated URLs include the domain:

```typescript
Route.group({ prefix: 'api', name: 'v1', domain: 'acme.example.com' }, () => {
  const users = Route.get('/users/:id', showUser);
  Route.name('users.show', users); // 'v1.users.show'
});

route('v1.users.show', { id: 1 }); // 'http://acme.example.com/api/users/1'
```

### Resource routes

`Route.resource()` registers the seven conventional CRUD routes
(`users.index`, `users.create`, `users.store`, `users.show`, `users.edit`,
`users.update`, `users.destroy`); `Route.apiResource()` skips `create`/`edit`:

```typescript
Route.resource('users', UserController); // /users, /users/create, /users/:user, ...
Route.apiResource('users', UserController);

Route.resource('users', UserController, { only: ['index', 'show'] });
Route.resource('users', UserController, { except: ['edit'] });
Route.resource('photos', PhotoController, { names: { index: 'photos.feed' } }); // full route names
Route.resource('photos', PhotoController, { names: 'gallery' }); // gallery.index, gallery.show, ...
Route.resource('users', UserController, { parameters: { user: 'uuid' } }); // /users/:uuid
Route.resource('posts', PostController, { middleware: 'auth', where: { post: '[0-9]+' } });

// Nested via dot notation; shallow drops the parent segments on item routes
Route.resource('users.posts', PostController); // GET /users/:user/posts/:post
Route.resource('users.posts', PostController, { shallow: true }); // GET /posts/:post

// Bulk registration
Route.resources({ photos: PhotoController, tags: TagController });
Route.apiResources({ photos: PhotoController });
```

### Singleton resources

Singleton resources represent a related model with no identifier of its own
(one avatar per user). `singleton` registers `show`/`edit`/`update`;
`creatable` adds `create`/`store`/`destroy`, `destroyable` adds just
`destroy`; `apiSingleton` keeps the API subset (and honours the same options
matrix as resources):

```typescript
Route.singleton('avatar', AvatarController); // GET /avatar, GET /avatar/edit, PUT|PATCH /avatar
Route.singleton('profile', ProfileController, { destroyable: true }); // + DELETE /profile
Route.singleton('videos.thumbnail', ThumbnailController); // /videos/:video/thumbnail
Route.apiSingleton('image', ImageController, { creatable: true });
Route.singletons({ avatar: AvatarController });
```

Resources whose models use soft deletes can accept trashed bindings:

```typescript
Route.resource('posts', PostController, { trashed: true }); // show/edit/update resolve trashed rows
Route.softDeletableResources({ posts: PostController, comments: CommentController });
```

### Fluent groups & controller groups

Every group attribute works both as an array and fluently; nested groups
merge in Laravel's order (outer prefixes/names first, inner domain and
controller win, middleware accumulates outer-to-inner, `where` merges):

```typescript
Route.prefix('api')->middleware('auth')->name('v1')->group(() => {
  Route.get('/users/:id', [UserController, 'show']);
});

Route.domain('acme.test').group(() => Route.get('/dashboard', DashboardControllerAction));

// Route::controller(): bare method names resolve against the group controller
Route.controller(UserController)
  .prefix('users')
  .middleware('auth')
  .group(() => {
    Route.get('/', 'index'); // UserController@index
    Route.post('/', 'store'); // UserController@store
    Route.get('/{other}', 'OtherController@show'); // explicit references win
  });

// Invokable controllers dispatch through __invoke
Route.get('/home', [HomeController]);
```

Group attributes can also be declared as missing-model handlers and scoped
bindings: `Route.group({ prefix, domain, name, middleware, withoutMiddleware, controller, where, scopeBindings, withoutScopedBindings }, callback)`
merges them exactly like the fluent chain above.

### Method handling

- A path that exists but not for the request verb answers **405** with an
  `Allow` header listing the registered verbs.
- **OPTIONS** to an existing path answers **204** with the same `Allow` header
  (register an `OPTIONS` verb explicitly to handle preflights yourself).

### Current route & request-scoped parameters

```typescript
Route.current(); // the Route instance serving the request (null outside dispatch)
Route.currentRouteName(); // its name, if any
```

Parameter binding is request-scoped: the matched registration is cloned per
dispatch, so concurrent requests to `/users/:id` each keep their own parameter
values and the shared route is never mutated.

### Route inspection

Registered routes expose Laravel's attribute surface:

```typescript
route.getName(); // the final (group-composed) name
route.getDomain(); route.getPrefix();
route.getController(); route.getControllerMethod();
route.uses(); // the handler
route.getAction(); // the Laravel action array: uses, controller, as, middleware, ...
route.getActionName(); // 'Controller@method' or 'Closure'
route.getDefaults(); // defaults('key', value) parameter bag
route.getMiddleware(); route.gatherMiddleware(); // route + controller middleware
route.can('update', 'post'); // adds the can:... middleware
route.missing(fn); route.missingUsing(MissingController); // binding failures
route.withTrashed(); // soft-deleted models resolve on this route
```

Controllers can also declare middleware statically - the list is gathered
into the dispatch pipeline and filtered per action:

```typescript
class PostController extends Controller {
  static middleware() {
    return ['auth', { middleware: 'owner', only: ['update', 'destroy'] }];
  }
}
```

### View, redirect & fallback routes

```typescript
Route.view('/welcome', 'welcome', { name: 'Ada' }); // renders through the View facade
Route.view('/teapot', 'teapot', {}, 418, { 'X-Brew': 'earl-grey' }); // status + headers
Route.redirect('/here', '/there', 307); // answers every verb, cacheable controller action
Route.permanentRedirect('/old', '/new'); // 301
Route.fallback((req, res) => res.status(404).send('Page not found')); // last-resort GET|HEAD route
```

### Missing models & authorization constraints

```typescript
// Parameter constraints: whereNumber/whereAlpha/whereAlphaNumeric/whereUuid/whereUlid/whereIn/whereRegex
Route.get('/users/:id', [UserController, 'show']).whereNumber('id');

// Answer binding failures with a callback or controller instead of the 404
Route.get('/posts/:post', [PostController, 'show']).missing((request, model, ids) =>
  Response.json({ gone: ids }, 410)
);
Route.resource('posts', PostController, { missing: (request) => redirect('/posts') });

// Gate routes through the 'can' middleware
Route.get('/posts/:post', [PostController, 'update']).can('update', 'post');
Route.can('view', 'dashboard').group(() => Route.get('/stats', StatsController));
```

## API Resources

Transformers shape how models appear in API responses, Laravel-style. A resource class wraps any value and maps it in `toArray()`; `X.collection(...)` wraps lists, `EnsembleCollection`s, and paginators alike.

```typescript
import { JsonResource } from '@orchestr-sh/orchestr';

class PostResource extends JsonResource {
  toArray(): Record<string, any> {
    return {
      id: this.resource.getKey(),
      title: this.resource.getAttribute('title'),
      author: this.whenLoaded('author'), // included only when the relation was eager-loaded
      comments_count: this.whenCounted('comments'), // only when withCount('comments') ran
      ...this.mergeWhen(this.resource.getAttribute('published'), { published_at: 'now' }),
    };
  }
}

Route.get('/posts', async () => PostResource.collection(await Post.query().with('author').get()));
Route.get('/posts/page', async () => PostResource.collection(Post.query().paginate(15)));
```

- Responses are `data`-wrapped by default. Change the key per class with `protected static wrap = 'post'`, turn wrapping off per instance with `->withoutWrapping()`, or per class with `PostResource.withoutWrapping()`.
- `->with({ extra: 1 })` / `additional(data)` merge top-level extras into the payload.
- Conditional pieces: `when(cond, valueOrFn)` (omitted entirely otherwise), `whenHas('title', (t) => ...)`, `whenLoaded('comments')` and its callback form for transforming loaded relations, `whenAggregated('comments', 'votes', 'sum')` for `withSum`-style columns. Values returned as `undefined` (the `MISSING_VALUE` sentinel) drop their key.
- Paginated collections embed the paginator's meta: `{ data: [...], meta: { total, per_page, last_page, next_page_url, prev_page_url } }` for `paginate()`, `{ data, links: { first, last, prev, next }, path, per_page }` for `cursorPaginate()`; simple paginators contribute no meta.
- A resource returns itself as JSON from any handler: route dispatch hands `JsonResponse` objects straight to the transport and `JSON.stringify`s everything else via the resource's `toJSON()` hook. Call `.response()` when you want the explicit `JsonResponse`, or build one yourself with `new JsonResponse(payload, 201, { 'X-Api': 'v1' })` for full status/header control.
- `X.collection(...)` wraps a list, an `EnsembleCollection` or a paginator and maps every item through `X` itself; standalone `ResourceCollection` subclasses instead point at their item mapper with `protected static collects = PostResource`. Single records: `new PostResource(post)` or `PostResource.make(post)`.

```typescript
class PostCollection extends ResourceCollection {
  protected static collects = PostResource;
}

return new PostCollection(posts).response(); // explicit JsonResponse
```

### JSON:API Resources

`JsonApiResource` is a sibling layer (Laravel 13's `Illuminate\Http\Resources\JsonApi`) that serialises compliant JSON:API documents without changing anything the plain `JsonResource` does. A resource declares its members - `toId()`, `toType()`, `toAttributes()`, `toRelationships()`, `toLinks()`, `toMeta()` - and the layer renders `{ jsonapi, data, included, links, meta }` under `Content-Type: application/vnd.api+json`.

```typescript
import { JsonApiResource, JsonApiRequest } from '@orchestr-sh/orchestr';

class UserResource extends JsonApiResource {
  toType(): string {
    return 'users';
  }

  toAttributes(request: JsonApiRequest): Record<string, any> {
    return { name: this.resource.getAttribute('name') };
  }
}

class PostResource extends JsonApiResource {
  // toId()/toType() may be omitted: ids fall back to getKey() and types to
  // the class name (PostResource → posts)
  toAttributes(request: JsonApiRequest): Record<string, any> {
    return { title: this.resource.getAttribute('title') };
  }

  toRelationships(request: JsonApiRequest): Record<string, any> {
    return { author: UserResource };
  }
}

return PostResource.collection(paginatedPosts).response(request);
```

- `data` carries resource objects with `type`, `id`, and `attributes`; relationship values never leak into attributes - declared relationships render as `relationships` identifiers (`{ type, id }`) instead.
- `?include=author.comments` renders relationship identifiers and one `included` entry per related resource (deduplicated by `type:id`, cycles included, unloaded relations omitted rather than lazy-loaded). Cap nesting with `JsonApiResource.maxRelationshipDepth(n)`; trim attributes per type with `?fields[posts]=title,body` (sparse fieldsets never break identifiers). Unknown include paths and fieldset types raise `JsonApiQueryException` (400).
- `?sort=-title` is rejected until a resource opts in via `protected sortableFields`; then `resource.sort(request)` hands parsed `{ field, direction }` entries to the query builder.
- Collection responses expose pagination as JSON:API members: `links: { self, first, prev, next, last }` plus `meta: { current_page, from, to, per_page, ... }` for length-aware and simple paginators, and cursor links/meta for `cursorPaginate()`.
- `JsonApiResource.configure({ version: '1.4', ext: [...], profile: [...], meta: {...} })` emits the `jsonapi` object and top-level meta; `with()`/`additional()` and the `toDocumentLinks()`/`toDocumentMeta()` hooks fill the same top-level members. Responses that the client's `Accept` header cannot carry raise `JsonApiNotAcceptableException` (406).
- Scaffold one with `orchestr make:resource PostResource --json-api`.

## Exception Handling

One `Handler` (bound in the container as `'exceptions'`) reports and renders
every error raised by the HTTP Kernel and the Router:

```typescript
import { abort, abort_if, abort_unless, AuthenticationException } from '@orchestr-sh/orchestr';

Route.get('/posts/:id', async (req) => {
  abort_if(!(await req.user()), 401); // throws AuthenticationException
  abort_unless(await req.can('view'), 403); // throws AccessDeniedHttpException
  abort(404, 'Post not found'); // throws NotFoundHttpException
});
```

Rendering is negotiated: JSON `{ message, errors? }` when the request expects
JSON or is served under the `api` prefix, and an HTML error page when the
client accepts `text/html` (stack traces appear only when `app.isDebug()`, which reads `APP_DEBUG`).
Status codes come from the exception hierarchy in `Foundation/Exceptions` -
`HttpException` (with custom headers), `NotFoundHttpException`,
`AccessDeniedHttpException` (403), `AuthenticationException` (401),
`ModelNotFoundException` (404) and `ValidationException` (422 with the error
bag). Add custom formats without touching the handler:

```typescript
kernel.getExceptionHandler().addRenderer(new MyXmlRenderer());
kernel.getExceptionHandler().dontReport(AuthenticationException); // variadic - pass classes, not an array
```

## Session & CSRF Protection

`SessionManager` builds session stores from config behind a `Store` contract,
with `array`, `file`, `cookie`, `database` and `redis` drivers built in - and
`extend()` registers new drivers without touching the manager (OCP). The file
store writes atomic, expiring `sess_<id>` payloads; the cookie store carries the
whole session in one HMAC-signed payload; the database store keeps rows in a
`sessions` table (`session:table` writes the migration); the redis store keeps
framework-encoded payloads in the shared Redis connections:

```typescript
import {
  ConfigServiceProvider,
  SessionServiceProvider,
  StartSession,
  PreventRequestForgeryMiddleware, // VerifyCsrfToken remains as an alias
  Session,
  session,
} from '@orchestr-sh/orchestr';

app.register(new ConfigServiceProvider(app, {
  app: { key: 'your-app-key' }, // signs cookie-store payloads
  session: {
    driver: 'database', // array | file | cookie | database | redis
    lifetime: 120, // minutes
    cookie: 'orchestr_session',
    path: '/',
    files: 'storage/framework/sessions',
    connection: null, // database/redis driver: null uses the default connection
    table: 'sessions',
    lottery: [2, 100], // writes that prune expired rows, Laravel's session.lottery
    encrypt: false, // seal payloads with the application encrypter
    // Redis driver: keys, request locking (Laravel's session.block family)
    prefix: 'orchestr_session_', // defaults to this; see the Redis driver below
    block: false, // serialize requests sharing a session ID
    block_lock_seconds: 10, // how long a held request lock survives
    block_wait_seconds: 10, // how long a waiting request holds off
    // HttpOnly + SameSite=Lax are defaults; Secure turns on in production
  },
}));

app.register(SessionServiceProvider);
kernel.use([StartSession, PreventRequestForgeryMiddleware]); // use() takes one middleware or an array

Route.post('/login', (req) => {
  req.session().regenerate(); // new ID + token on login, data preserved
  Session.put('user_id', 1); // Session facade / session() / req.session()
  Session.flash('status', 'Welcome back'); // available for exactly one request
});
```

The database driver stores one row per session - `id`, nullable indexed `user_id`,
`ip_address`, `user_agent`, a base64 `payload` and an indexed `last_activity` - and
reads an expired row as a missing session. `orchestr session:table` writes that
migration; `orchestr session:garbage-collect` prunes expired rows, and the
`lottery` does the same work on a slice of writes. Both go through the store's
single `gc()` method. Payloads are opaque on disk with `encrypt: true`, sealed
through the same encrypter encrypted cookies use. Because the driver reads and
writes through the database, `StartSession` awaits `session.start()` before the
route runs and waits for the queued write after the response has been sent;
standalone use awaits `store.start()` and `store.whenSaved()`.

The redis driver runs on the shared `redis` manager (ticket 054): the same
framework-encoded payload the database store writes (base64 JSON, sealable with
`encrypt`) lands at `<prefix><id>`, and `connection` picks the Redis connection
block the same way it picks the database one. This is where the driver differs
from the others:

- **TTL is the store.** Every write refreshes the key's expiry to
  `lifetime` minutes - sliding expiry, like Laravel's redis session driver on
  top of the cache store - while a read is a lone `GET`: it never creates a key
  and never extends one. Redis ages sessions out, so `gc()` reports zero pruned
  sessions and `session:garbage-collect` stays compatible but is effectively a
  no-op; there is also no `lottery` to run.
- **Keyspace.** Payload and request-lock keys live under `prefix`
  (`orchestr_session_` by default; locks take the additional `lock:` segment),
  so they can never collide with the cache (`orchestr_cache_`) or queue
  (`queues:`) keyspaces.
- **Request locking.** With `block: true`, requests sharing a session ID claim
  an owner-checked `SET NX EX` lock before reading: the lock lasts
  `block_lock_seconds`, a waiter retries up to `block_wait_seconds` and then
  fails with `LockTimeoutException` instead of racing, and the lock is released
  through a Lua compare-and-delete on every success and error path - a release
  Redis never hears about expires on its own. This is the fix for concurrent
  same-session requests clobbering each other's writes.
- **Failure behaviour.** A Redis that cannot be reached fails `start()`/
  `whenSaved()` loudly (and an unconfigured one explains that the driver needs
  the `redis` service); the cookie keeps carrying the session ID either way.

```typescript
app.register(RedisServiceProvider); // the shared manager the driver rides on

// config: { session: { driver: 'redis', connection: 'sessions', block: true },
//           database: { redis: { connections: { sessions: { host: '127.0.0.1' } } } } }
```

CSRF middleware (`PreventRequestForgeryMiddleware`, Laravel 13's
`PreventRequestForgery`) rejects unsafe methods unless the request vouches for
itself: `Sec-Fetch-Site: same-origin` passes on its own (add `same-site` with
`PreventRequestForgery.allowSameSite()`), and anything else must carry the
session token via the `_token` input, the `X-CSRF-TOKEN` header, or the
`X-XSRF-TOKEN` header mirroring the readable `XSRF-TOKEN` cookie it sets for
SPAs - failing both answers 419 (Page Expired). `HEAD`, `GET` and `OPTIONS` are
never challenged, and neither are URIs through `config.csrf.except` (wildcards
allowed), `makePreventRequestForgery({ except: [...] })`, or the static
`PreventRequestForgery.except([...])`. `useOriginOnly()` (or
`PreventRequestForgery.originOnly = true`) drops the token fallback entirely -
an untrusted origin then answers 403 - and stops handing out the cookie.
`VerifyCsrfToken` / `makeVerifyCsrfToken` remain as aliases of the same
middleware, and `PreventRequestForgery.flushState()` clears the static hooks
between tests. Read the token in forms with `csrf_token()` / `csrf_field()`:

```typescript
import { csrf_field, PreventRequestForgery } from '@orchestr-sh/orchestr';

Route.get('/charge', () => `<form method="POST" action="/charge">${csrf_field()}</form>`);

// Subdomain apps trust the site, and a test suite starts each case clean
PreventRequestForgery.allowSameSite();
PreventRequestForgery.flushState();
```

## Cookies

`CookieJar` builds cookies from the application's defaults and queues them for
the next response, so controllers, guards and middleware never need the
transport. `AddQueuedCookiesToResponse` (installed by `CookieServiceProvider`)
empties the queue onto the response as its headers are written - queued cookies
and cookies set directly with `res.cookie(...)` serialize through the same code,
and the queue is drained at the request boundary so nothing leaks:

```typescript
import {
  AddQueuedCookiesToResponse,
  CookieFacade as Cookie,
  CookieServiceProvider,
  cookie,
} from '@orchestr-sh/orchestr';

app.register(CookieServiceProvider);
kernel.use(AddQueuedCookiesToResponse); // prepended for you when a Kernel is bound

Route.get('/theme', (_req, res) => {
  cookie().queue('theme', 'dark', 60 * 24); // minutes; sent with this response
  cookie().queue('session', 'admin', 0, '/admin'); // keyed by name *and* path
  cookie().unqueue('session', '/admin'); // take one back out
  cookie().expire('theme'); // queue a clearing cookie: Max-Age=0 + past Expires

  return res.send('ok');
});

const invite = cookie('invite', 'abc123'); // just the cookie, jar defaults applied
Cookie.forever('welcome', 'yes').maxAge; // 34560000 - 400 days
```

Defaults come from `config('cookie')` (falling back to the cookie entries of
`config('session')`, as Laravel does): `path`, `domain`, `secure` and
`same_site`. A `SameSite=None` cookie is always written `Secure`, values are
percent-encoded unless the cookie is marked `raw`, and `cookie()` /
`Cookie.queue()` / `res.cookie(new Cookie(...))` all reach the same response.

### Encrypted cookies

With an encrypter registered, `CookieServiceProvider` also installs
`EncryptCookies` ahead of the queue drain: incoming cookies are decrypted
into the request's cookie bag before any downstream middleware or route reads
them, and every response cookie - direct or queued - is encrypted once as its
headers are written, attributes intact. Session IDs, `XSRF-TOKEN`,
remember-me recallers and the maintenance bypass all stay confidential on the
wire while the session, CSRF and guard flows keep working unchanged:

```typescript
import {
  EncryptCookies,
  EncryptionServiceProvider,
  ConfigServiceProvider,
} from '@orchestr-sh/orchestr';

app.register(new ConfigServiceProvider(app, { app: { key: 'base64:...' } }));
app.register(EncryptionServiceProvider); // EncryptCookies passes through without it
app.register(CookieServiceProvider); // installs EncryptCookies + AddQueuedCookiesToResponse
```

Values are authenticated with an HMAC prefix derived from the cookie's own
name and key, so a payload cannot be replayed under a different cookie name;
tampered, foreign-key, wrong-name and never-encrypted cookies read as absent
(`req.cookie('theme')` answers `undefined`) instead of throwing or leaking
ciphertext into application code. Rotating `APP_KEY` keeps old cookies
decryptable through the encrypter's previous keys while new cookies seal with
the current one:

```typescript
// config/app.ts
export default { key: 'base64:new...', previous_keys: ['base64:old...'] };
```

Cookies other systems must see in plain text are excluded from the cycle and
pass through byte-for-byte in both directions - either process-wide through
the static list, or per application through the container-bound instance:

```typescript
EncryptCookies.except(['auth_purpose', 'analytics']); // every instance, process-wide
app.make<EncryptCookies>('cookie.encrypt').disableFor('preview_toggle'); // this app

EncryptCookies.flushState(); // drop static exclusions + serialisation state (tests)
```

`EncryptCookies.serialize(true)` switches payloads onto the encrypter's
serialisation layer, so array-style cookies decrypt member by member with
each member validated under its `name[index]` identity.

## Logging

Orchestr mirrors Laravel's `Illuminate\Log` channel system: a single `Log`
facade drives many configurable channels, each writing through its own driver
to its own destination while sharing one message pipeline. Register the
provider and every framework subsystem (`Log.channel(...)`, the exception
handler, queues) resolves through the same manager.

```typescript
import { LogServiceProvider, Log } from '@orchestr-sh/orchestr';
import { Config } from '@orchestr-sh/orchestr/Facades';

app.instance('config', new Config({
  logging: {
    default: 'stack',
    channels: {
      stack: { driver: 'stack', level: 'debug', channels: ['daily', 'stderr'] },
      daily: { driver: 'daily', path: 'storage/logs/laravel.log', days: 14, level: 'debug' },
      stderr: { driver: 'stderr', formatter: 'json' },
    },
  },
}));
app.register(LogServiceProvider);
await app.boot();
```

### Channels and drivers

`Log.channel(name)` (alias `Log.driver(name)`, defaulting to `logging.default`)
returns a `Logger` for a channel, built from its config and cached. Supported
drivers match Laravel/Monolog:

| Driver        | Destination                                                        |
| ------------- | ------------------------------------------------------------------ |
| `single`      | one file (`path`), append + optional `permission`/`locking`        |
| `daily`       | date-suffixed files (`path`), rotated at the day boundary, `days` retention |
| `stderr`      | the standard-error stream                                          |
| `syslog`      | the system logger (inject a `syslog` client)                       |
| `errorlog`    | the runtime error log                                              |
| `null`        | discards records                                                   |
| `slack`       | posts to an incoming webhook (`url`); fails clearly when unconfigured |
| `papertrail`  | syslog-framed lines over a socket (`url`); fails clearly when unconfigured |
| `stack`       | fans out to `channels`, honoring each member's own level           |
| `array`/`memory` | keeps records in memory (tests / assertions)                    |

Every channel accepts `level` (PSR threshold), `formatter` (`line`/`json`/
`message`/`slack`, or an injected instance), `replace_placeholders` (re-interpolate
`{key}` at format time), `time_format`, `bubble`, and a top-level `emergency`
target the manager falls back to when a channel cannot be built.

### Formatters and records

Records render through a `Formatter` with a stable shape - `[timestamp]
name.LEVEL: message {context} {extra}` for the line format, one documented JSON
object per line for `json`. Context, extra data and exceptions are normalized
the same way across every formatter: thrown `Error`s expand to message, class,
file/line, stack frames and their previous/cause chain, circular references
become `[Circular]`, and values under a `redact` key (integrating the hidden
context bag below) are replaced rather than leaked.

```typescript
Log.channel('single').info('user {id} signed in', { id: 1 });   // interpolates to "user 1 signed in"
Log.channel('single').error('charge failed', { exception });    // exception + cause chain rendered
Log.withContext({ tenant: 9 }).info('scoped');                   // derived logger, parent untouched
Log.stack(['daily', 'stderr']).warning('fan out');               // on-demand aggregate
Log.build({ driver: 'memory' }).debug('on-demand channel');      // inline config, not registered
```

`Log.listen(record => ...)` observes every record the manager writes before it
reaches handlers (and a `MessageLogged` event is dispatched through the event
bus). `Log.shareContext({ ... })` adds context to every later record on all
channels, while a `Logger` derived with `withContext`/`withoutContext` keeps its
own scoped bag. Because the manager owns file handles, `close()` flushes them and
a process-exit hook releases them at shutdown.

## Log Context

Laravel's [log context](https://laravel.com/docs/12.x/context) attaches
shared, request-scoped metadata (`request_id`, `user_id`, ...) that every log
record picks up automatically and every queued job inherits. Orchestr ships the
same `Illuminate\Log\Context` API - but a Node server runs many requests at
once in one process, so the repository's state lives in **async scopes**
(`node:async_hooks.AsyncLocalStorage`) instead of process-global mutable data.
Register the provider and the whole framework follows:

```typescript
import { ContextServiceProvider } from '@orchestr-sh/orchestr';

app.register(ContextServiceProvider);
await app.boot();
```

Add values through the `Context` facade or the `context()` helper. The HTTP
kernel wraps every request (routing, middleware, and exception handling) in a
fresh scope, and the one log processor merges the context into every record:

```typescript
import { Context } from '@orchestr-sh/orchestr/Facades';

// inside a route or middleware of the running request
Context.add('request_id', crypto.randomUUID());
Context.add({ user_id: user.id, tenant: 'acme' });

logger.info('user signed in'); // record.context carries request_id + the rest
```

Precedence is fixed and documented: **call-site context > logger `withContext()`
> context repository** - ambient values fill records but never overwrite what
the application explicitly passed.

Sensitive values belong in the hidden bag. They are absent from `all()`, from
log records, and from error messages, and only the explicit `*Hidden` APIs see
them:

```typescript
Context.addHidden('api_key', apiKey);

Context.all(); // never includes api_key
Context.getHidden('api_key');
Context.hasHidden('api_key');
Context.onlyHidden(['api_key']);
```

The full bag surface mirrors Laravel: `has`/`missing`, `all`, `get`, `pull`,
`only`, `except`, `add`, `addIf`, `remember`, `forget`, stack operations
(`push`/`pop`/`stackContains`), and counters (`increment`/`decrement`) - each
with its hidden variant (`addHidden`, `getHidden`, `pushHidden`,
`hiddenStackContains`, ...). `flush()` clears the current scope and
`isEmpty()` checks both bags.

`scope()` runs a callback with temporary values and restores everything - on
return, on throw, and on rejected promises - while concurrent scopes stay
isolated from each other:

```typescript
await Context.scope(
  async () => {
    Context.add('step', 'checkout');
    await processCart(); // logs inside see step=checkout
  },
  { step: 'placeholder' },
  { internal_token: token }
);
```

Queued jobs carry the dispatching context with them: the provider snapshots it
into the job payload (the `illuminate:log:context` key, through Laravel's
`createPayloadUsing` seam), and the worker restores that snapshot **for that
job only** - later jobs dispatched without it start clean, and nothing leaks
back into the worker. Values must be JSON-safe; closures are rejected rather
than serialized.

The `ContextDehydrating` / `ContextHydrated` events hook the round trip, and
hydration failures can be rescued:

```typescript
Context.dehydrating((outbound) => outbound.add('dispatched_via', 'api'));
Context.hydrated((restored) => restored.addIf('user_id', restored.getHidden('user_id')));

Context.handleUnserializeExceptionsUsing((error, key, value, hidden) => null);
```

## Hashing & Encryption

`HashManager` puts password hashers behind the `Hasher` contract with three
drivers: `scrypt` (the default, pure `node:crypto` - no native addon
required), `bcrypt` and `argon2` (each an optional peer dependency that is
only loaded when used; installing orchestr without them yields an error that
names the package to add). Hash strings embed their algorithm and cost
parameters, so `check()` verifies old hashes correctly and `needsRehash()`
spots cost or algorithm changes:

```typescript
import { ConfigServiceProvider, HashServiceProvider, Hash, hash } from '@orchestr-sh/orchestr';

app.register(new ConfigServiceProvider(app, {
  hashing: { driver: 'scrypt', scrypt: { cost: 16384 } }, // or bcrypt/argon2
}));
app.register(HashServiceProvider);

const hashed = Hash.make('secret'); // hash('secret') works too
Hash.check('secret', hashed); // true - constant-time
Hash.check('wrong', hashed); // false
if (Hash.needsRehash(hashed)) { /* cost changed - rehash on login */ }
Hash.verifyConfiguration(); // throws when the configured options cannot round-trip
```

The `Encrypter` is AES-256-GCM with base64 JSON payloads carrying `iv`,
`value` and `tag`; tampered payloads or foreign keys fail with a
`DecryptException`, and an invalid `APP_KEY` (base64: prefixed, plain base64
or raw 32-byte) fails fast at boot:

```typescript
import { ConfigServiceProvider, EncryptionServiceProvider, Crypt, encrypt, decrypt } from '@orchestr-sh/orchestr';

app.register(new ConfigServiceProvider(app, {
  app: { key: 'base64:' + crypto.randomBytes(32).toString('base64') },
}));
app.register(EncryptionServiceProvider);

Crypt.decrypt(Crypt.encrypt({ a: 1 })); // { a: 1 }  (encrypt()/decrypt() too)
Crypt.decryptString(Crypt.encryptString('secret')); // 'secret'

class Credential extends Ensemble {
  static fillable = ['secret'];
  static casts = { secret: 'encrypted' }; // stores ciphertext, reads plaintext
}
```

## Signed URLs

`UrlGenerator` (reached through the router, the `Route` facade or
`kernel.middlewareAlias('signed', ValidateSignature)`) signs URLs with an
HMAC-SHA256 of the app key, covering path and query. An optional
`expires` (unix seconds or a `Date`) limits the link's lifetime, and the
middleware answers invalid, modified or expired signatures with a 403:

```typescript
import { ValidateSignature } from '@orchestr-sh/orchestr';

kernel.middlewareAlias('signed', ValidateSignature);

const route = Route.get('/unsubscribe/:id', unsubscribe).middleware('signed');
Route.name('unsubscribe', route);

const url = Route.signedRoute('unsubscribe', { id: 1 }); // ?signature=...
const temp = Route.temporarySignedRoute('unsubscribe', Math.floor(Date.now() / 1000) + 1800, { id: 1 });

Route.hasValidSignature(request); // false for a modified path or expired link
```

## Authentication

`AuthManager` builds guards from the Laravel-shaped `auth.*` config (`defaults.guard`,
`guards`, `providers`, `passwords`). Two guard drivers ship built-in - `session` and
`token` - and `Auth.extend()` registers custom drivers without touching the manager
(OCP). Guards own authentication; `EnsembleUserProvider` owns user retrieval (SRP),
configurable per provider with the model class, credential columns, password column
and rehash-on-login behaviour:

```typescript
import {
  ConfigServiceProvider,
  AuthServiceProvider,
  Authenticate, // 'auth' alias - installed on boot
  RedirectIfAuthenticated, // 'guest' alias - installed on boot
  Ensemble,
  HasAuthenticatable,
  Auth, // facade - auth() helper resolves a guard
  RedirectResponse,
  StartSession,
} from '@orchestr-sh/orchestr';

class User extends HasAuthenticatable(Ensemble) {
  static fillable = ['name', 'email', 'password'];
  getTable() {
    return 'users';
  }
}

app.register(new ConfigServiceProvider(app, {
  auth: {
    defaults: { guard: 'session' },
    guards: {
      session: { driver: 'session', provider: 'users' },
      token: { driver: 'token', provider: 'users', hash: false }, // Authorization: Bearer, ?api_token
    },
    providers: { users: { driver: 'ensemble', model: User, credentials: ['email'] } },
    passwords: { users: { provider: 'users', table: 'password_reset_tokens', expire: 60 } },
  },
}));

app.register(SessionServiceProvider);
app.register(HashServiceProvider);
app.register(AuthServiceProvider);
kernel.use(StartSession);
await app.boot(); // installs the 'auth' / 'guest' middleware aliases

Route.post('/login', async (req, res) => {
  await Auth.forRequest(req, res).attempt(req.only(['email', 'password']), req.input('remember') === '1');
  // session ID regenerated on login; remember=true stores a token on the
  // user and queues the `remember_{guard}_recaller` cookie
  return new RedirectResponse('/dashboard');
});

Route.get('/me', (req) => req.user()).middleware('auth'); // 401 JSON / login redirect for guests
Route.get('/login', loginForm).middleware('guest'); // authenticated visitors go home
await Auth.logout(); // clears the session and the stored remember token
```

## Password Resets & Email Verification

The auth flows users reach when they cannot log in or need to confirm their
address. Both share the signed-URL and notification infrastructure: the
`Password` facade / `password()` helper drive a `PasswordBroker` backed by a
`DatabaseTokenRepository` (hashed tokens, expiry, one-per-minute throttle on
the `password_reset_tokens` table), while the `HasVerifiedEmail` concern and
the `verified` middleware guard routes behind a confirmed address.

```typescript
import {
  Ensemble,
  HasAuthenticatable,
  HasPasswordReset, // Laravel's CanResetPassword trait: the broker contract
  HasVerifiedEmail, // Laravel's MustVerifyEmail trait: the verified columns
  Password, // facade - password() helper resolves a broker
  PasswordResetServiceProvider,
  PasswordBroker,
  registerPasswordResetRoutes,
  registerEmailVerificationRoutes,
  EnsureEmailIsVerified, // 'verified' alias - installed on boot
} from '@orchestr-sh/orchestr';

class User extends HasVerifiedEmail(HasPasswordReset(HasAuthenticatable(Ensemble))) {
  static fillable = ['name', 'email', 'password'];
  getTable() {
    return 'users';
  }
}

// auth.passwords.<broker> = { provider, table, expire (minutes), throttle (seconds),
//                             driver? }   - the 'database' driver ships built-in, and
//                                           Password.extend(name, factory) adds more
// auth.verification      = { provider, expire (minutes for the signed URL) }
// Both sections default to Laravel's canonical values
// (users / password_reset_tokens / 60 / 60), so registering the provider is
// often all an app needs:
app.register(new ConfigServiceProvider(app, { auth: { providers: { users: { driver: 'ensemble', model: User } } } }));
app.register(PasswordResetServiceProvider); // after AuthServiceProvider

registerPasswordResetRoutes(router); // password.email / password.reset (signed) / password.update
registerEmailVerificationRoutes(router); // verification.notice / verification.verify (signed+throttled) / verification.send (throttled)

// The flow, service-layer:
const status = await Password.sendResetLink({ email: 'ada@example.com' });
// RESET_LINK_SENT | INVALID_USER | RESET_THROTTLED - the mailed link is a
// signed URL to password.reset valid for the broker's expire window

await Password.reset({ email, token, password: 'new-secret' }); // hashes, rotates the remember
// token, invalidates the link; PASSWORD_RESET | INVALID_USER | INVALID_TOKEN

// Controllers stay thin; the route helpers ship Breeze/Fortify-shaped ones
// (PasswordResetLinkController, NewPasswordController, VerifyEmailController,
// EmailVerificationNotificationController, EmailVerificationPromptController)
// and EmailVerificationRequest validates the signed {id}/{hash} pair.

Route.get('/dashboard', dashboard).middleware('verified');
// guests -> 401/login redirect, unverified -> 403 JSON or verification.notice
```

- `Password.sendResetLink({ email })` mails the `CanResetPassword`
  notification only for known addresses and reports `INVALID_USER` otherwise;
  re-requesting inside the throttle window answers `RESET_THROTTLED`.
- Tokens are stored as HMAC-SHA256 hashes with their creation time; a valid
  token resets the password and is deleted (expired or reused tokens fail
  with `INVALID_TOKEN`).
- `registerEmailVerificationRoutes` sends a temporary signed URL to
  `verification.verify` (`{id}/{sha1(email)}`); clicking it marks
  `email_verified_at` and redirects. Resends run behind `auth` + a
  6-per-minute throttle (`resendThrottle` option to tune).
- The `password_reset_tokens` table matches Laravel's migration shape:
  `email` (primary), `token`, `created_at` (unix seconds).

## Authorization

`AuthServiceProvider` also registers the shared `Gate` service (`'gate'` in the
container, reachable through the `Gate` facade): one place where ability
callbacks, model policies, and `before`/`after` overrides resolve. The `'can'`
middleware, `Request.can/cannot/authorize`, `FormRequest.authorize()` and
`Rule.can()` all call the same gate, and denials throw the
`AuthorizationException` the exception handler renders as a 403 - carrying the
denial's message and status when the gate provided one:

```typescript
import { AuthServiceProvider, GateFacade as Gate, Policy, Rule, FormRequest } from '@orchestr-sh/orchestr';
// (plain `Gate` from the main entry is the underlying service class; its methods are
// instance methods. The facade - statics like these - is `GateFacade`, or `Gate`
// from '@orchestr-sh/orchestr/Facades'.)

class PostPolicy extends Policy {
  viewAny(user: Authenticatable): boolean {
    return true;
  }

  update(user: Authenticatable, post: Post): boolean | Response {
    return post.authorId === user.getAuthIdentifier() ? true : this.deny('Only authors may edit posts.');
  }
}

app.register(AuthServiceProvider); // binds 'gate' and installs the 'auth'/'guest'/'can' aliases

Gate.policy(Post, PostPolicy); // explicit registration (OCP: policies are registered, never hard-coded)
Gate.define('update-post', (user, post) => user?.getAuthIdentifier() === post.authorId);
Gate.before((user) => ((user as User)?.isSuperAdmin ? true : null)); // overrides every check for admins

await Gate.allows('update', post); // true | false
await Gate.denies('update', post);
await Gate.authorize('update', post); // Response - throws AuthorizationException on denial
await Gate.inspect('update', post); // Response with allowed/message/status, no throw
await Gate.forUser(null).allows('view', post); // check a specific user (or a guest)

// Policies are also discovered by convention: Gate.usePolicyNamespace('App\\Policies')
// resolves container-bound `App\\Policies\\PostPolicy` (and `PostPolicy`) classes,
// `Gate.guessPolicyNamesUsing(fn)` replaces the guesser, and a model's static
// `policy` property points at its policy without any registration.

Route.put('/posts/:post', update).middleware(['auth', 'can:update,post']); // 403 'Only authors...' on denial

class UpdatePostRequest extends FormRequest {
  protected async authorize() {
    return this.can('update', this.routeParam('post')); // the same gate, no duplicated checks
  }

  protected rules(): ValidationRules {
    return { title: ['required', Rule.can('update', this.routeParam('post'))] }; // gate-backed field rule
  }
}
```

## Filesystem & File Uploads

`FilesystemManager` builds disks from the `filesystems` config section behind a
small `Disk` contract (`put`, `get`, `exists`, `delete`, `copy`, `move`, `size`,
`lastModified`, `files`/`allFiles`, `directories`/`allDirectories`,
`makeDirectory`, `deleteDirectory`, `url`, `path`, `temporaryUrl`) over a
lower-level driver contract, so another cloud driver can be registered later
with `manager.extend(...)` without touching callers (OCP). Built in: the
`local`, `public` and `null` disks with configurable roots and URLs; the local
adapter jails every path below its root (`..` escapes throw
`PathTraversalException`) and writes atomically via temp-file + rename:

```typescript
import { ConfigServiceProvider, FilesystemServiceProvider, Storage, storage_path } from '@orchestr-sh/orchestr';

app.register(new ConfigServiceProvider(app, {
  filesystems: {
    default: 'local', // storage/app, no URLs
    disks: {
      local: { driver: 'local', root: storage_path('app') },
      public: { driver: 'local', root: storage_path('app/public'), url: '/storage' },
      null: { driver: 'null' }, // accepts writes, stores nothing
    },
  },
}));
app.register(FilesystemServiceProvider);

await Storage.put('notes.txt', 'Hello World'); // default disk
(await Storage.get('notes.txt'))?.toString(); // Buffer reads
await Storage.disk('local').delete('notes.txt');

Storage.disk('public').url('avatars/photo.png'); // '/storage/avatars/photo.png'
```

The `s3` driver runs the same contract against S3-compatible object storage -
Amazon S3, MinIO, Cloudflare R2, Spaces and friends. AWS SDK v3 is an
optional peer dependency, resolved lazily like `sharp`, so an app that never
configures an s3 disk never imports it and one that does gets a single
actionable `npm install @aws-sdk/client-s3 @aws-sdk/s3-request-presigner`
message instead of a module-resolution stack trace. Disks accept strings,
Buffers and readable streams, stream reads and writes, server-side copy and
move, visibility (`public-read` ACLs, automatically skipped on R2), key
prefixes through `root`, presigned `temporaryUrl`s, and derive `url` from the
bucket/endpoint; provider failures throw credential-redacted
`S3OperationFailedException`s and missing objects surface as
`FileNotFoundException`, while the same `PathTraversalException` jailing
applies below the root prefix:

```typescript
app.register(new ConfigServiceProvider(app, {
  filesystems: {
    default: 'local',
    disks: {
      photos: {
        driver: 's3',
        key: process.env.AWS_ACCESS_KEY_ID, // never interpolated into errors or logs
        secret: process.env.AWS_SECRET_ACCESS_KEY,
        region: 'auto',
        bucket: 'media',
        endpoint: 'https://account.r2.cloudflarestorage.com', // MinIO: set usePathStyleEndpoint
        root: 'uploads', // key prefix every path lands under
        visibility: 'private',
        url: 'https://cdn.example.com', // public URL base; signed urls use temporaryUrl
      },
    },
  },
}));

await Storage.disk('photos').put('avatars/photo.png', stream);
Storage.disk('photos').url('avatars/photo.png'); // https://cdn.example.com/uploads/avatars/photo.png
await Storage.disk('photos').temporaryUrl('avatars/photo.png', new Date(Date.now() + 60_000));
```

Multipart requests (any method with a body, DELETE included) are parsed by
`Request::parseBody()` with per-file and per-body memory ceilings: file parts
arrive as `UploadedFile` instances through `request.file('avatar')`,
`request.hasFile()` and `request.allFiles()`, oversized parts are rejected as
invalid uploads instead of exhausting memory, and storing delegates entirely
to the Disk contract - `store('avatars')` writes hash-named files to the
configured disk and returns the stored path, `storeAs`/`storePublicly`/
`storePubliclyAs` cover explicit names and the public disk:

```typescript
import { UploadedFile } from '@orchestr-sh/orchestr';

Route.post('/profile', async (request) => {
  const avatar = request.file('avatar') as UploadedFile; // multipart body parsed by parseBody()

  const path = await avatar.store('avatars'); // storage/app/avatars/<hash>.png
  const publicPath = await avatar.storePublicly('avatars'); // served at /storage/avatars/<hash>.png

  return { path, publicPath };
});
```

Upload validation is wired into the existing rules: `file`, `image`, `mimes`,
`mimetypes`, `dimensions` and the kilobyte `min`/`max`/`size` checks read the
upload's bytes (magic-byte MIME sniffing and image headers), so a text file
renamed `.png` fails `image` and a 4 MB upload fails `max:1024`.

## Image Processing

`Image` ports Laravel 13's `Illuminate\Image`: the fluent handle records every
edit as an immutable transformation descriptor in declaration order,
`ImagePipeline` validates those descriptors and the memory budget against
header metadata only, and a driver does the pixel work. The bundled `sharp`
backend is an optional peer dependency that is resolved lazily, so a missing
install surfaces one actionable `npm install sharp` message instead of a
module-resolution stack trace. Registering another GD/Imagick-style backend
means implementing the `ImageDriver` contract - `Image` and the pipeline never
change (OCP), and custom transformations reach handles through the
`registerTransformation` registry plus `image.apply(name, args)`:

```typescript
import { Config, ConfigServiceProvider, Image, ImageServiceProvider } from '@orchestr-sh/orchestr';

app.instance('config', new Config({
  image: {
    driver: 'sharp',
    limits: { maxPixels: 40_000_000, maxInputBytes: 16 * 1024 * 1024 }, // memory guards
    output: { quality: 85, metadata: 'strip' },
  },
}));
app.register(ImageServiceProvider); // binds the manager as 'image'

const image = Image.from('photos/cuba.jpg')
  .resize(320, 240)
  .cover(100, 100)
  .grayscale()
  .blur(5);

const webp = await image.toBuffer('webp', 80); // explicit format + quality
await image.save('photos/cuba-thumb.webp');     // or save(path, quality)
await image.toDataUrl({ format: 'jpeg' });      // base64 data URL
```

Transformations match Laravel's set - `resize`, `scale`, `crop`, `cover`,
`contain`, `orient`, `rotate`, `flipHorizontally`, `flipVertically`,
`grayscale`, `blur`, `sharpen` - and each returns a new handle, so a plan can
be branched before it is executed. Inputs are file paths, Buffers, or readable
streams; the source format comes from magic bytes (a text file renamed `.png`
fails immediately, never trusted by name), and dimensions, crop coordinates
(checked against the size the crop will *actually* see, through the projected
plan), rotation angles, blur/sharpen amounts, quality and target formats are
validated with clear `InvalidTransformationException` /
`InvalidOutputOptionsException` messages. Oversized images fail before pixels
are decoded: `image.limits.maxInputBytes` bounds path stats, buffer sizes and
stream reads, `maxPixels` bounds the header-reported dimensions
(`ImageSizeExceededException`).

Responses are served without buffering twice - the single encoded buffer rides
straight onto the transport:

```typescript
Route.get('/preview/:id', (req) => Image.from(path).cover(640, 480).response('preview.webp'));
Route.get('/download/:id', (req) => Image.from(path).format('jpeg').download('photo.jpg'));
Route.get('/stream/:id', () => Image.from(path).stream()); // StreamedResponse, one encode
```

`response()` sends inline, `download()` attaches, and `stream()` defers the
encode to the response callback; `preserveMetadata()` / `stripMetadata()` make
EXIF handling explicit (strip is the default). `ImageManager::extend()` and the
`Image` facade mirror Laravel's seams the same way the hashing and filesystem
managers do.

## Mail

`MailManager` builds mailers from the `mail` config section, a `Mailer`
renders a `Mailable` through the Blade view layer and hands the finished
`MailMessage` to a `Transport` - the single seam between the mail layer
and the outside world (OCP). Built-in transports: `log` (writes the
rendered message to the log), `array` (keeps messages for assertions),
`smtp` (the optional `nodemailer` peer dependency, imported lazily like
`ioredis` for the redis queue), `sendmail` (a local MTA binary, argv
passed safely with the serialized message on stdin), `ses` (signed
requests to the AWS SES JSON API, or an injected SDK-shaped client),
`postmark` and `resend` (their HTTP email APIs through the `http`
binding, so `Http.fake()` records them), `failover` (its first healthy
named mailer) and `roundrobin` (rotates deterministically across its
named mailers). Unknown transports and missing credentials fail when the
mailer resolves, never at boot; each mailer may carry its own `from`,
`replyTo` and redirect-`to` envelope config.

```typescript
import { ConfigServiceProvider, MailServiceProvider, Mailable } from '@orchestr-sh/orchestr';
import { Mail } from '@orchestr-sh/orchestr/Facades';

app.register(new ConfigServiceProvider(app, {
  mail: {
    default: 'log', // mail.mailers key
    from: { address: 'hello@app.test', name: 'My App' },
    mailers: {
      smtp: { transport: 'smtp', host: 'smtp.example.com', port: 587, auth: { user: 'key', pass: 'secret' } },
      log: { transport: 'log' },
      array: { transport: 'array' },
      ses: { transport: 'ses', key: 'AKIA...', secret: '...', region: 'us-east-1' },
      postmark: { transport: 'postmark', token: '...' },
      resend: { transport: 'resend', key: 're_...' },
      marketing: { transport: 'array', from: { address: 'brand@app.test' }, to: { address: 'devnull@app.test' } },
      failover: { transport: 'failover', mailers: ['smtp', 'log'] },
      roundrobin: { transport: 'roundrobin', mailers: ['smtp', 'ses'] },
    },
    attachments: { disk: 'public' }, // default disk for attachFromStorage
  },
}));
app.register(MailServiceProvider);

// A Mailable describes the message; the Mailer sends it (SRP).
class WelcomeMail extends Mailable {
  constructor(private user: { email: string; name: string }) {
    super();
  }

  envelope() {
    return { subject: `Welcome, ${this.user.name}!`, to: this.user.email };
  }

  content() {
    return { view: 'emails.welcome', data: { user: this.user } };
  }
}

await Mail.to(user.email).send(new WelcomeMail(user)); // default mailer
await Mail.mailer('failover').send(new WelcomeMail(user)); // named mailer
await Mail.to(user.email).subject('Override').locale('de').send(new WelcomeMail(user)); // per-send choices
await Mail.queue(new WelcomeMail(user), ['ada@example.com']); // via the queue subsystem
await Mail.later(60, new WelcomeMail(user)); // delayed
await Mail.raw('Ping', '<p>Pong</p>', (m) => m.addTo('ops@app.test')); // no mailable
```

Every delivery runs through events: `MessageSending` fires before the
transport sees the message (listeners may mutate it, or cancel the send
by returning `false`), `MessageSent` only after a success, and
`MessageFailed` on the failure path - including queued sends whose job
fails, which also invokes the mailable's own `failed()` hook. Mailers
also take `alwaysTo` / `alwaysFrom` / `alwaysReplyTo` overrides (the
redirect keeps the original addressing in `X-Original-*` headers) and
per-mailer `always(callback)` hooks:

```typescript
import { Event } from '@orchestr-sh/orchestr/Facades';
import { MessageSending } from '@orchestr-sh/orchestr';

Event.listen(MessageSending, (event) => {
  if (event.message.recipients().some((r) => r.address.endsWith('@bounced.test'))) {
    return false; // cancel the send
  }
});

Mail.mailer('log').alwaysTo('devmail@app.test'); // development capture
```

`content()` may also call the fluent builders instead of returning
config - `this.subject(...)`, `this.from(...)`, `this.view(...)` /
`this.html(...)` / `this.text(...)` / `this.markdown(...)` /
`this.with({...})` - and every setter doubles as a getter when called
with no arguments. Text parts resolve Laravel-style: an explicit
`text()` body wins, otherwise a `<view>.text` sibling template
(`emails/welcome/text.html` beside `emails/welcome.html`) is rendered
when it exists. Markdown bodies run through one render path too: the
template is rendered, converted with the bundled Markdown subset, and
the source stays as the plain-text part.

Attachments read from buffers, paths and storage disks through the same
resolver:

```typescript
class InvoiceMail extends Mailable {
  content(): void {
    this.view('emails.invoice')
      .attachData(Buffer.from('1,2,3'), 'line-items.csv') // buffer
      .attach('/srv/files/contract.pdf', { as: 'Contract.pdf' }) // local path
      .attachFromStorage('invoices/latest.pdf') // mail.attachments.disk
      .attachFromStorageDisk('public', 'logo.png', undefined, { inline: true, cid: 'logo' });
  }
}
```

Mail is queueable through the queue subsystem: `Mail.queue()` /
`Mail.later()` (and `Mail.to(...)->queue(...)` / `->later(...)`) dispatch
a `SendQueuedMailable` job that a worker delivers with the same mailer -
on the `sync` driver that means inline delivery.

Custom transports register beside the built-ins:

```typescript
mail().registerTransport('webhook', (config) => new WebhookTransport(config.url));
```

and `Mail.fake()` swaps the mailer for the recorder without ever
touching a transport - `assertSent` / `assertSentTo` / `assertQueued` /
`assertSentThrough` and their negatives (see [Testing](#testing)).

## Notifications

`NotificationSender` routes a notification to its recipients and hands each
one to a channel - `mail` (delivered by the mail subsystem), `database` (rows
in the `notifications` table) and `broadcast` (through the `broadcast`
container binding, the broadcasting layer). A `Notification`
only *describes* the message (`via`, `toMail`, `toDatabase`, `toBroadcast`,
`toArray`); routing is the sender's business and delivery belongs to the
channel classes behind the `Channel` contract, so
`Notification::extend('pager', channel)` adds a delivery mechanism without
touching any of them.

```typescript
import { ConfigServiceProvider, NotificationServiceProvider, Notifiable } from '@orchestr-sh/orchestr';
import { Notification } from '@orchestr-sh/orchestr/Facades';

app.register(new ConfigServiceProvider(app, {
  notifications: {
    mail: { mailer: null }, // a mail.mailers key, or null for the default mailer
    from: { address: null, name: null }, // sender for mail that declares none
    queue: { connection: null }, // connection queueable notifications dispatch on
    channels: {}, // custom channels, by name
  },
}));
app.register(NotificationServiceProvider);

class InvoicePaid extends Notification {
  constructor(private invoice: Invoice) {
    super();
  }

  via(): string[] {
    return ['mail', 'database'];
  }

  // A Mailable: rendered by the mail layer, not rebuilt here (DRY).
  toMail() {
    return new InvoicePaidMail(this.invoice);
  }

  toDatabase(): Record<string, any> {
    return { subject: `Invoice #${this.invoice.id} paid`, total: this.invoice.total };
  }
}

class User extends Notifiable(Ensemble) {
  static fillable = ['name', 'email'];

  getTable(): string {
    return 'users';
  }
}

const user = await User.create({ name: 'Ada', email: 'ada@example.com' });

await user.notify(new InvoicePaid(invoice)); // both channels, straight from via()
```

`Notifiable` gives a model `notify()` / `notifyNow()`, `routeNotificationFor()`
and the `notifications()` morph relation over its stored rows. Channels ask
the recipient where to deliver, in Laravel's order: a
`routeNotificationForMail()` method, then a property of that name, then the
built-in default - the `email` attribute for mail, `notifications()` for
database. Which channels a send uses follows the same precedence: the
channels argument wins, then `via()`, then `['mail']`. `Notification::send`,
`Notification::sendNow`, `notification()` and the models all route through
the one `notifications` binding.

### Storing Notifications

`notifications:table` writes the migration the database channel reads:

```bash
npx orchestr notifications:table
```

```typescript
await user.notifyNow(new InvoicePaid(invoice));

const rows = await user.notifications().getResults(); // DatabaseNotification[]

await rows[0].markAsRead(); // and markAsUnread(), isRead(), isUnread()
await DatabaseNotification.unread().get(); // and DatabaseNotification.read()
```

`DatabaseNotification` keys each row with a UUID, keeps the payload in the
JSON `data` column (`toDatabase()`, falling back to `toArray()`) and links
back to its recipient through the polymorphic `notifiable` relation.

### On-Demand Notifications

No model required. The routes ride along on an `AnonymousNotifiable`, which
answers the same `routeNotificationFor` question a model does, so no channel
ever branches on the kind of recipient it has:

```typescript
await Notification.route('mail', 'guest@example.com').notify(new InvoicePaid(invoice));

await Notification.route('mail', 'guest@example.com')
  .route('database', relation)
  .via(['mail']) // narrows the collected routes down
  .notify(new InvoicePaid(invoice));
```

### Queued Notifications

Marking a notification `queued = true` - the same runtime marker queued
listeners use, standing in for Laravel's `implements ShouldQueue` - makes
`send()` dispatch a `SendQueuedNotification` job instead of delivering
inline. `sendNow()` always delivers, and `queue()` / `later()` queue on
demand:

```typescript
class InvoicePaid extends Notification {
  public readonly queued = true;

  viaQueue(): string {
    return 'high';
  }

  viaConnection(): string {
    return 'redis';
  }
}

await Notification.send([ada, grace], new InvoicePaid(invoice)); // one job, both recipients
await Notification.later(60, ada, new InvoicePaid(invoice));
```

The worker delivers with `sendNow`, so a notification already queued is never
queued a second time, and `viaQueue()` / `viaConnection()` /
`notifications.queue.connection` decide where the job lands. On the `sync`
driver that means delivery during the send, like queued mail.

### Notification Events

Every delivery fires `NotificationSent` - one per channel, carrying that
channel's response - and a channel that raises fires `NotificationFailed`
with the error before it is rethrown. Subscribe through the event subsystem
exactly as with any other event, or `Event.fake()` to assert on them.

### Testing Notifications

`Notification.fake()` swaps the whole subsystem for a recorder: channels
never run, and sends are remembered instead. Assertions match by class, name,
instance or predicate:

```typescript
const notifications = Notification.fake();

await user.notify(new InvoicePaid(invoice));

notifications.assertSentTo(user, InvoicePaid, (n) => n.invoice.id === 42);
notifications.assertSentOnDemand(InvoicePaid);
notifications.assertSentTimes(InvoicePaid, 1);
notifications.assertCount(1);
```

`this.fakeNotifications()` in a TestCase does the same thing and is restored
with the application, and because the fake lives at the `notifications`
binding, model calls, facades and helpers all record against it without
knowing.

## Broadcasting

`Broadcast` (the facade, or the `broadcast()` helper) is Orchestr's port of
Laravel's broadcasting layer. A `BroadcastManager` selects a **driver**
(`log`, `null`, `pusher`) from the `broadcasting` config; the driver's
`Broadcaster` **delivers** a normalised event to its channels; and a
`ChannelAuthorizer` keeps private/presence channel **authorization** in its
own place - three concerns that never reach into each other (SRP). Every
driver shares one event/payload normalisation path, so `broadcastAs()`,
`broadcastWith()` and channel resolution behave identically no matter which
driver is configured (DRY), and a new driver only formats its own wire payload
(OCP).

```typescript
import { BroadcastServiceProvider } from '@orchestr-sh/orchestr';
import { Broadcast } from '@orchestr-sh/orchestr/Facades';

app.register(new ConfigServiceProvider(app, {
  broadcasting: {
    default: 'log', // 'log' | 'null' | 'pusher'
    connections: {
      log: { driver: 'log' },
      null: { driver: 'null' },
      pusher: { driver: 'pusher', key: 'AP…RET', app_id: '42' },
    },
  },
}));
app.register(BroadcastServiceProvider);
```

### Broadcasting events

An event broadcasts the moment it names channels through `broadcastOn()`
(the structural twin of Laravel's `implements ShouldBroadcast`). It can
customise the wire name (`broadcastAs()`), the payload
(`broadcastWith()`), gate itself (`broadcastWhen()`), and choose a queue
(`broadcastQueue()` / `broadcastConnection()`):

```typescript
import { Event, PrivateChannel } from '@orchestr-sh/orchestr';

class OrderShipped extends Event {
  constructor(private order: Order) {
    super();
  }

  broadcastOn() {
    return [new PrivateChannel(`orders.${this.order.id}`), `users.${this.order.userId}`];
  }

  broadcastAs() {
    return 'order.shipped';
  }

  broadcastWith() {
    return { id: this.order.id, carrier: this.order.carrier };
  }
}

// Dispatching a ShouldBroadcast event fans it out to the active driver.
await OrderShipped.dispatch(order);

// Or broadcast directly, without an event class.
await Broadcast.broadcast(new PrivateChannel('orders.1'), 'order.shipped', { id: 1 });
```

The dispatcher defers the broadcast until an event's database transaction
commits (when the event carries `shouldDispatchAfterCommit`), and a broadcast
with a `broadcastQueue()` is pushed through the queue subsystem as a
`BroadcastEvent` job. Mark an event `readonly broadcastNow = true`
(`ShouldBroadcastNow`) to always deliver it synchronously.

### Authorizing channels

Private and presence channels are guarded by callbacks registered with
`Broadcast.channel()` / `Broadcast.presence()`. The `{param}` placeholders in
the pattern are extracted from the incoming channel name and passed to the
callback after the authenticated user; a falsey result - or a guest on a
guarded channel - is denied.

```typescript
Broadcast.channel('orders.{id}', (user, id) => user.ownsOrder(Number(id)));
Broadcast.presence('rooms.{id}', (user, id) => user.canJoin(Number(id)) && { user_id: user.id, user_info: { name: user.name } });
```

`registerBroadcastRoutes(router)` (or the `BroadcastController`) serves the
`/broadcasting/auth` endpoint: it verifies the subscription through those
callbacks and returns the active driver's auth response (a Pusher-signed
`auth`/`channel_data` pair, or `{}` for log/null).

### Faking broadcasts

`Broadcast.fake()` swaps the subsystem for a recorder; nothing is delivered and
broadcasts are remembered for assertions:

```typescript
const broadcast = Broadcast.fake();

await OrderShipped.dispatch(order);

broadcast.assertBroadcast(OrderShipped);
broadcast.assertBroadcastOn(['private-orders.1', 'users.7'], OrderShipped);
broadcast.assertNotBroadcast(OrderCancelled);
broadcast.assertBroadcastTimes(OrderShipped, 1);
broadcast.assertNothingBroadcast(); // throws once anything was recorded
```

`this.fakeBroadcast()` in a TestCase does the same thing, restored with the
application.

## HTTP Client

`Http` (the facade, or the `http()` helper) is Orchestr's port of Laravel's
HTTP client: a fluent `Factory`/`PendingRequest` builds the request, a
`Transport` sends it, and `Response` wraps the answer (SRP). The default
transport rides Node's built-in `fetch` (Node 22+), and any adapter behind
the `Transport` contract can replace it - the fluent API never touches fetch
internals (OCP).

```typescript
import { Http } from '@orchestr-sh/orchestr/Facades';

// Verbs: get, post, put, patch, delete, head, options.
const response = await Http.get('https://api.example.com/users');

// Response interrogation.
response.status(); // 200
response.ok(); // status === 200 - successful() covers the 2xx range
response.failed(); response.clientError(); response.serverError();
response.json(); // whole body; json('data.0.name', 'fallback') uses dot notation
response.text(); response.body();
response.headers(); response.header('x-rate-limit');
response.object(); response.collect(); // Support Collections for the body

// Building requests.
await Http.withHeaders({ 'X-Client': 'orchestr' }).get(url);
await Http.withToken('secret').get(url); // Authorization: Bearer secret
await Http.withBasicAuth('sam', 'hunter2').get(url);
await Http.withDigestAuth('sam', 'secret').get(url); // answers the 401 challenge
await Http.withCookies({ theme: 'dark' }, 'example.com').get(url);
await Http.acceptJson().timeout(2.5).connectTimeout(1).get(url);
await Http.withOptions({ redirect: 'manual' }).get(url); // transport passthrough
await Http.withBody('<xml/>', 'application/xml').post(url);
await Http.beforeSending((request) => console.log(request.method)).get(url);

// Bodies: JSON by default, form or multipart on request.
await Http.post('https://api.example.com/users', { name: 'Ada' }); // JSON
await Http.asForm().post(url, { name: 'Ada' }); // application/x-www-form-urlencoded
await Http.attach('photo', bytes, 'photo.jpg').post(url, { caption: 'hi' }); // multipart

// Downloads stream to disk through sink().
await Http.sink('/tmp/report.pdf').get(reportUrl);
```

Failed responses are returned, not thrown - escalate explicitly with
`response.throw()` (raises a `RequestException` on 4xx/5xx, `throwIf` /
`throwUnless` for conditions) or at the request level with
`Http.throw()`, `Http.throwIf(condition)`. Connection failures arrive as
`ConnectionException`, and expired budgets as `TimeoutException`:

```typescript
const response = await Http.get('https://api.example.com/users/1');

if (response.status() === 404) {
  // Failed responses come back for inspection - no exception, the Laravel default.
}

await Http.get(url).then((r) => r.throw()); // throws RequestException on 4xx/5xx

// Retries: attempts, delay (ms), exponential backoff via closures or
// an array schedule, and the throwIf/retryWhen hooks.
await Http.retry(3, 100).post(url, payload); // 3 attempts, 100ms apart
await Http.retry(3, (attempt) => attempt ** 2 * 100).get(url); // exponential
await Http.retry([100, 200, 400]).get(url); // per-attempt schedule
await Http.retry(3, 100, (exception) => exception.response?.status() === 429).get(url);
await Http.throwIf((response) => response.serverError()).retry(3, 100).get(url);
```

### Faking Outbound HTTP

`Http.fake()` intercepts requests at the client - nothing hits the network
for matched patterns - records every exchange, and answers from Laravel-style
stubs: strings (text), objects (JSON), numbers (status), `Http.response(...)`
envelopes, callbacks, `ConnectionException`s and sequences:

```typescript
import { Http } from '@orchestr-sh/orchestr/Facades';

Http.fake({
  'https://api.example.com/users': { data: [{ id: 1 }] }, // JSON 200
  'https://api.example.com/*': (request) => request.method === 'DELETE' ? 204 : null, // pattern + fallthrough
  'https://hooks.example.com/*': Http.response('queued', 201, { 'X-Hook': 'yes' }),
});

await Http.withToken('secret').get('https://api.example.com/users');

// Assertions over the recorded requests.
Http.assertSent('https://api.example.com/users');
Http.assertSent((request, response) => request.header('authorization') === 'Bearer secret' && response!.ok());
Http.assertNotSent('https://api.example.com/admin');
Http.assertSentCount(1);
Http.assertNothingSent(); // after Http.fake() resets records

// Sequences pop one response per request.
const sequence = Http.fakeSequence('https://flaky.test/*');
sequence.pushStatus(500).pushStatus(500).push({ recovered: true });

// Simulated failures.
Http.fake({ 'https://dead.test/*': Http.failedConnection() });
Http.fake({ 'https://errors.test/*': Http.failedRequest({ message: 'nope' }, 422) });

// Refuse anything that no stub answers.
Http.preventStrayRequests();
await Http.get('https://surprise.test/'); // throws: unexpected and unmocked request

Http.stopFaking(); // drop all stubs and recordings
```

`Request` records inside callbacks expose `url`, `method`, `headers()`,
`header()`, `body()`, `data()` / `input('key')`, `files()` / `hasFile()`, and
`attemptNumber()`. With `HttpServiceProvider` registered the facade resolves
the container's `http` binding; standalone scripts and tests fall back to a
process-wide default factory, so `Http.fake()` works without an application.

## Process Execution

Processes run through a Laravel-shaped component over `node:child_process`:
the same `Process` facade, fluent options, result object and exceptions as
`Illuminate\Process`. `run` invokes a process and awaits its result, while
`start` returns an `InvokedProcess` to work with while the child runs.

```typescript
import { Process } from '@orchestr-sh/orchestr/Facades';

// Array commands execute directly - no shell, arguments pass verbatim.
const result = await Process.run(['node', 'script.js', '--flag']);

result.command(); // "'node' 'script.js' '--flag'"
result.successful(); // exit code was 0
result.failed();
result.exitCode(); // number | null (128 + N when killed by signal)
result.output(); // captured stdout
result.errorOutput(); // captured stderr
result.seeInOutput('done'); // contains-check on stdout
result.seeInErrorOutput('oops');

// String commands are the explicit opt-in to shell execution: they run
// through the platform shell verbatim - nothing is interpolated internally.
await Process.run('echo shell-pipe | wc -l');
```

Fluent options mirror Laravel - and every option applies to both sync and
async invocation:

```typescript
const result = await Process
  .path('/srv/import') // working directory
  .env({ IMPORT_PATH: '/srv/data', LOAD_PATH: false }) // false/null removes an inherited var
  .input('payload for stdin') // written to stdin, then stdin closes
  .timeout(120) // total budget, 60s default; throws when exceeded
  .idleTimeout(30) // max silence between chunks of output
  .output((type, chunk) => log.info(chunk)) // real-time stdout/stderr callback
  .run(['bash', 'import.sh']);

// forever() disables the total budget; quietly() captures nothing (the
// output callbacks still fire); tty() hands the child the parent's
// terminal where supported (Process.supportsTty()).
await Process.forever().quietly().run(['bash', 'bulk.sh']);
```

`throw` / `throwIf` turn failed results into result-aware exceptions and
return the result unchanged on success:

```typescript
await Process.run(['composer', 'install']).throw(); // ProcessFailedException
await Process.run(['composer', 'update']).throwIf($condition);

// Timeouts terminate the child and throw ProcessTimedOutException
// (timeoutType: 'general' | 'idle') carrying the captured result.
try {
  await Process.timeout(5).run(['bash', 'slow.sh']);
} catch (error) {
  error instanceof ProcessTimedOutException; // true
  error.result.output(); // whatever was written before the kill
}
```

Asynchronous processes continue doing application work while the child
runs, and expose ids, signals, incremental output and guarded waits:

```typescript
const process = await Process.timeout(120).start(['bash', 'import.sh']);

process.id(); // OS pid while running, null after
process.running();

// do other work...
process.output(); // everything captured so far
process.latestOutput(); // stdout since the last call
process.latestErrorOutput(); // stderr since the last call

while (process.running()) {
  process.ensureNotTimedOut(); // throws once the budget has lapsed
}

process.signal(12); // SIGUSR2 - numbers or Node signal names

const final = await process.wait(); // ProcessResult, throws on timeout
```

`waitUntil` stops waiting as soon as its callback returns truthy, so a
long-running child can be driven by its own output:

```typescript
const process = await Process.start(['node', 'server.js']);

await process.waitUntil((type, output) => output.includes('Ready...'));
// process.running() is still true here - the wait stopped, not the child

process.signal('SIGTERM');
await process.wait();
```

With `ProcessServiceProvider` registered the facade resolves the container's
`process` binding (a singleton `Factory`); standalone scripts and tests fall
back to a process-wide default factory. The factory tracks started-but-
unsettled processes so a shutdown hook can terminate them with
`dispose()` - Node, unlike PHP, has no destructors to kill children for you.

### Faking Processes

Application tests never need to execute real commands. `Process.fake(...)`
installs answers per command pattern - `*` wildcards included, with the most
specific pattern answering a command - and nothing spawns:

```typescript
Process.fake({
  'git *': Process.result('nothing to commit'), // stdout, stderr, exit code
  'composer install': Process.sequence().push(Process.result('', 'resolve failed', 1)).push('installed'),
});

const result = await Process.run(['git', 'status']); // no child process

result.output(); // 'nothing to commit\n'
result.command(); // "'git' 'status'"
result.exitCode(); // 0

// Sequences advance per matching command pattern and fail clearly when spent.
await Process.run('composer install'); // exit code 1
await Process.run('composer install'); // 'installed'
```

Fakes can be shorthands or callbacks as well as results: a string is stdout,
an array is lines of stdout, a number is an exit code, an `Error` is thrown,
and a callback receives the `PendingProcess` - so it can answer per command,
environment or path. Pools (`concurrently`) and pipelines (`pipe`) fan out
over the same builder, so they are faked and recorded the same way.

Every faked invocation is recorded for Laravel's assertions, which accept
command strings, argument arrays or predicates:

```typescript
Process.assertRan('git status');
Process.assertRan(['git', 'status']);
Process.assertRanTimes((pending, result) => pending.getPath() === '/srv', 2);
Process.assertDidntRun('rm -rf /');
Process.assertRanInOrder(['git status', 'git commit -m "init"']);
Process.assertNothingRan();
```

`describe()` scripts a whole asynchronous lifecycle instead of one final
result - a process id, staged stdout/stderr released one line per `running()`
call, a final exit code - so background/pool code is testable without timing:

```typescript
Process.fake({ 'build *': Process.describe().output('compiling').output('done').runsFor(2).exitCode(0) });

const invoked = await Process.start('build app');

invoked.running(); // true, and 'compiling\n' is delivered to the output callback
invoked.latestOutput(); // staged lines, incrementally
invoked.signal('SIGTERM'); // recorded - hasReceivedSignal('SIGTERM')

const final = await invoked.wait(); // 'compiling\ndone\n', exit code 0
```

By default an unmatched command still runs for real; `preventStrayProcesses()`
makes that an error raised before a child could spawn:

```typescript
Process.preventStrayProcesses();

await Process.run('npm test'); // throws: Attempted process [npm test] without a matching fake.
```

`stopFaking()` restores real execution, drops the fake table and the stray
guard, and clears the recording; `TestCase.fakeProcesses()` installs fakes and
undoes them on teardown, so faking never leaks between tests.

## Concurrent Tasks

Slow, independent operations can run at the same time through the Laravel-shaped
`Concurrency` facade: `run(tasks, timeout?)` executes the tasks and answers with
their results in the caller's own shape - positional for arrays, same keys for
records - while `defer(tasks)` parks work to run after the response has been
sent. Three drivers implement one contract: `process` (each task in a supervised
Node child, Laravel 13's default), `worker` (each task in a `worker_threads`
worker), and `sync` (sequential in the parent, for deterministic tests).

```typescript
import { Concurrency } from '@orchestr-sh/orchestr/Facades';

const [userCount, orderCount] = await Concurrency.run([
  () => countUsers(), // self-contained functions only, see below
  () => countOrders(),
]);

const counts = await Concurrency.run({
  users: () => countUsers(),
  orders: () => countOrders(),
}); // { users: ..., orders: ... }

// Each task may run at most 30 seconds; exceeding it terminates the task's
// worker/child and rejects with TaskTimedOutException (named by task key).
await Concurrency.run([slowA, slowB], 30);

// Pick a driver per call, or set config('concurrency.default') / CONCURRENCY_DRIVER.
const results = await Concurrency.driver('worker').run([...]);
```

Node's serialization note, versus PHP: JS functions carry their scope chain and
there is no `use (...)` equivalent, so tasks must be **self-contained**. The
process and worker drivers serialize `fn.toString()` through a deterministic
wire format and fail explicitly - `TaskSerializationException`, naming the
captured identifiers - instead of silently reading a same-named global in the
child. For tasks that need module-scope dependencies, pass a module task; the
worker/child imports it by path (relative to the app base path) and invokes the
named export with structured-clone-safe arguments:

```typescript
await Concurrency.run([
  { module: 'app/Tasks/report.mjs', export: 'sendReport', arguments: [{ day: 'yesterday' }] },
]);
```

Inputs and results only cross the boundary when they are transferable: plain
data, `Date`, `RegExp`, `Map`, `Set`, `BigInt`, typed arrays and errors in both
isolated drivers (`structuredClone` natively in workers, a tagged JSON envelope
in children); functions, sockets and other live values reject with a
serialization error rather than degrading. Task rejections arrive as
`TaskFailedException` carrying the original task key plus the child/worker-side
stack; failed runs terminate every sibling's resources before settling, so no
worker or child is ever leaked.

### Deferring Work

`Concurrency.defer(...)` registers tasks during a request and runs them only
after the response has been sent - exactly once, per request (Node serves many
requests concurrently, so deferred buckets are async-scoped, not process-global
like Laravel's PHP request model). Failures in deferred work go through the
exception handler (nothing is thrown at an already-finished response), `always`
callbacks also run after failed requests/commands, and the console and test
shutdown paths await pending work before exiting:

```typescript
router.post('/orders', (req, res) => {
  const order = Order.create(req.body);

  Concurrency.defer([
    () => reportMetrics(), // runs after the response is flushed
    () => warmCaches(),
  ]);

  res.json(order);
});
```

With `ConcurrencyServiceProvider` registered, the HTTP kernel flushes each
request's deferred callbacks after sending the response, and `TestCase` flushes
anything left over at teardown (defaulting `concurrency.default` to `sync`, the
Laravel testing posture). `manager.dispose()` / application shutdown stop all
in-flight workers and children; a process `'exit'` hook kills children too.

## Localization


Validation messages and application strings resolve through a Laravel-shaped
translator: `lang/{locale}/{group}` files, `:name` replacement, `|`
pluralization with `{0}` / `[1,19]` / `[20,*]` specs, a locale fallback chain,
and `package::file.key` namespaced package lines.

### Setup

```typescript
import { TranslationServiceProvider } from '@orchestr-sh/orchestr';

app.register(TranslationServiceProvider); // binds the 'translator'
await app.boot();
```

```typescript
// config/app.ts
export default {
  locale: 'en', // app.locale - the active language
  fallback_locale: 'en', // app.fallback_locale - second lookup when a key misses
};
```

Boot reads `app.locale` / `app.fallback_locale` and preloads both locales, so
module-backed language files answer synchronous lookups from the first
request. JSON lines always load lazily.

### Language files

```bash
npx orchestr lang:publish # writes lang/en/validation.ts + lang/en/attributes.ts (--locale=fr --force)
```

```typescript
// lang/en/messages.ts
export default {
  welcome: 'Welcome!',
  greeting: 'Hello, :name!',
  apples: 'There is one apple|There are :count apples',
  counted: '{0} None|[1,19] A few|[20,*] Many',
  nested: { deep: 'Dot keys reach nested lines' },
};
```

- `lang/{locale}/{group}.ts` default-exports a nested object - `messages.nested.deep` reads through it; `{group}.json` files answer identically
- flat `lang/{locale}.json` files answer bare keys (`__('welcome')` reads the '*' group)
- packages ship lines under their own root and register it: `Lang.addNamespace('shop', 'vendor/shop/lang')` makes `shop::products.offer` resolve

### Helpers & facade

```typescript
import { __, trans, trans_choice } from '@orchestr-sh/orchestr';
import { Lang } from '@orchestr-sh/orchestr/Facades';

__('messages.welcome'); // 'Welcome!'
__('messages.greeting', { name: 'Sam' }); // 'Hello, Sam!'
trans('messages.welcome'); // alias of __()
trans_choice('messages.apples', 2); // 'There are 2 apples' - `:count` / `%count%` are provided

Lang.get('messages.greeting', { name: 'Sam' });
Lang.choice('messages.counted', 20); // 'Many'
Lang.has('messages.nope'); // false
Lang.setLocale('fr');
await Lang.preload('fr'); // await module-backed lines before the first sync read
Lang.locales(); // every locale the lang/ roots provide
```

Missing keys fall back to the fallback locale, then answer with the key
itself. `Validator`, the `SetLocale` middleware and the `Lang` facade all
resolve the same container translator, so validation and application strings
never diverge.

### Accept-Language negotiation

```typescript
import { SetLocale } from '@orchestr-sh/orchestr';

kernel.use(SetLocale); // or kernel.middlewareAlias('locale', SetLocale)
```

The middleware parses the request's `Accept-Language` header (q-values
included), matches the best preferred locale against `Lang.locales()` -
exact tags first, then region folding so `en-GB` lands on `en` - and
switches the translator for the rest of the request. Unrecognized headers
leave `app.locale` in place.

### Translated validation messages

Once a translator is bound the Validator resolves its defaults from
`lang/{locale}/validation.ts` (`validation.required`, size-based
`validation.min.string` variants chosen by value type, per-field
`validation.custom.{field}.{rule}`) and display names from
`lang/{locale}/attributes.ts` (`attributes.first_name` -> "First name"):

```typescript
const v = Validator.make({ email: '' }, { email: 'required' });

await v.validate();
v.errors().first('email'); // 'The email address field is required.' - once attributes.ts maps email => 'email address'
```

Errors live in a Laravel `MessageBag` (`v.errors().getMessages()` for the
plain field map); failed requests flash a `ViewErrorBag` of named bags plus
old input into the session - see [docs/validation.md](./docs/validation.md).

Constructor-supplied custom messages still win; untranslated rules keep the
built-in English strings, so validation behaves exactly as before without
published language files.

## Testing

Orchestr ships a Laravel-shaped testing layer on top of Vitest: a `TestCase`
base class that boots a fresh application per test, a test client that drives
requests through the real HTTP Kernel (no second server), response and
database assertions, service fakes and time travel.

```typescript
import { RefreshDatabase, TestCase } from '@orchestr-sh/orchestr';
import type { Router } from '@orchestr-sh/orchestr';

class PodcastTest extends RefreshDatabase(TestCase) {
  protected providers() {
    return [...super.providers(), RouteServiceProvider];
  }

  protected defineEnvironment(config) {
    config.set('queue.default', 'sync');
  }

  protected defineRoutes(router: Router) {
    router.post('/podcasts', async (req) => Podcast.create(req.all()));
  }

  // PHPUnit-style: `new PodcastTest()` collects these into a describe block.
  async testCreatesAPodcast() {
    const response = await this.postJson('/podcasts', { title: 'Deep Work' });

    response.assertCreated().assertJsonPath('title', 'Deep Work');

    await this.assertDatabaseHas('podcasts', { title: 'Deep Work' });
  }
}

new PodcastTest();
```

Ordinary Vitest files work too: construct the case once, and helpers boot the
application lazily (`beforeEach`/`afterEach` are registered automatically
when a class declares no `test*` methods).

### Making Requests

`TestCase` exposes the Laravel verb surface - `get`, `post`, `put`, `patch`,
`delete`, `postJson`, `putJson`, `patchJson`, `deleteJson`, `json`, `call` -
plus request customisation: `withHeaders`, `withToken`, `withCookies`,
`withSession`, `actingAs($user, $guard?)` and `followingRedirects()`. Cookies
set by a response are carried into the next request like a browser jar.

Responses come back as `TestResponse` with the familiar assertions:
`assertStatus`, `assertOk`, `assertCreated`, `assertNoContent`,
`assertRedirect`, `assertSee`, `assertSeeText`, `assertDontSee`,
`assertJson`, `assertJsonPath`, `assertJsonStructure`, `assertJsonCount`,
`assertHeader`, `assertCookie`, `assertSessionHas`, `assertSessionHasErrors`
and friends.

### Database Assertions

`assertDatabaseHas`, `assertDatabaseMissing`, `assertDatabaseCount`,
`assertDatabaseEmpty`, `assertModelExists`, `assertModelMissing`,
`assertSoftDeleted` and `assertNotSoftDeleted` query the application's own
connections, so they see everything the code under test wrote:

```typescript
await this.assertDatabaseHas(await Podcast.find(id));
await this.assertSoftDeleted('podcasts', { id: 1 });
```

`RefreshDatabase` migrates once per process and wraps every test in a
transaction that is rolled back afterwards; `DatabaseTransactions` wraps and
rolls back without ever migrating. Both keep in-memory SQLite schemas alive
across the application rebuild that happens per test.

### Fakes

Side-effecting services swap for recorders - each returns the fake for
assertions, and the TestCase restores them automatically:

```typescript
const queue = this.fakeQueue();      // Queue.fake(): assertPushed, assertNotPushed...
const bus = this.fakeBus();          // Bus.fake(): assertDispatched per channel, assertChained, assertBatched...
const events = this.fakeEvents();    // Event.fake(): assertDispatched...
const http = this.fakeHttp({ 'https://api.example.com/*': { ok: true } }); // stubs fetch
const mail = this.fakeMail();        // Mail.fake(): assertSent / assertSentTo / assertQueued...
const notifications = this.fakeNotifications(); // assertSentTo...
const storage = this.fakeStorage();  // Storage.fake(): in-memory disks, assertExists...
const cache = this.fakeCache();      // Cache.fake(): every store is an array store
const processes = this.fakeProcesses({ 'git *': Process.result('ok') }); // no children spawn
```

`Queue.fake()`, `Bus.fake()`, `Event.fake()`, `Storage.fake()`, `Cache.fake()`,
`Mail.fake()`, `Notification.fake()` and `Process.fake()` are also available
straight off the facades, and `Http` - whose outbound subsystem is still on
its way - is exported from the testing module until it lands.

### Time Travel

`travelTo`, `travel`, `freezeTime` and `travelBack` rewrite what `Date.now()`
and `new Date()` report - cache expiries, session lifetimes and cron
expressions all follow the travelled clock, and teardown restores real time:

```typescript
this.travelTo('2030-01-01T00:00:00Z');
await this.assertDatabaseHas('tokens', { expires_at: '2030-01-08 00:00:00' });
```

### Exception Handling

`withoutExceptionHandling()` makes requests rethrow whatever the route
raises (404s keep rendering); `expectException(Class)` arms the next request
so a matching throw passes the test and a silent one fails it.
`withExceptionHandling()` restores rendering.

## Collections, Strings & Helpers


### Collections

`Collection` is a real `Array` subclass: list items live in normal array slots (indexing, `for...of`, spread), while keyed entries (`put`, `groupBy`, `keyBy` results) are string-keyed properties. Transforms return **new** collections; only `transform`, `put`, `push`, `prepend`, `pop`, `shift`, `pull` and `forget` mutate in place. Comparisons (`where`, `contains`, `search`, `diff`, ...) use Laravel's loose `==` semantics.

```typescript
import { collect } from '@orchestr-sh/orchestr';

const users = collect([
  { id: 1, name: 'Anna', age: 30, role: 'admin' },
  { id: 2, name: 'Ben', age: 25, role: 'user' },
]);

users.where('role', 'admin').pluck('name').all(); // ['Anna']
users.groupBy('role').get('user')?.pluck('name').all(); // ['Ben']
collect([1, 2, 3]).flatMap((x) => [x, x * 10]).all(); // [1, 10, 2, 20, 3, 30]
collect([0, 1, false, 2, '', 3]).filter().all(); // [1, 2, 3]
collect().first(undefined, 'fallback'); // 'fallback'
```

The method surface mirrors Laravel's: `all keys values get has first last pluck map mapWithKeys flatMap filter reject reduce reduceWithKeys each sum avg median mode min max count isEmpty isNotEmpty contains doesntContain where whereIn whereNotIn firstWhere sortBy sortByDesc sort reverse slice take skip chunk collapse flatten unique merge concat combine diff intersect search groupBy keyBy put push prepend pop shift pull forget transform when unless tap pipe random shuffle implode join toArray toJson toJSON`, plus the statics `Collection.make/wrap/unwrap/range/times`. There is no async/lazy side to it - everything is synchronous.

One important note for ORM users: `Model.query().get()` resolves to a **plain array** of models. Wrap it with `collect(...)` when you want the fluent API. Loaded relations, by contrast, hydrate as `EnsembleCollection<T>` - a `Collection` subclass that adds `modelKeys()`, `find(key)`, `only/except(keys)`, `chunkModels(size)`, `toArray()` via `toObject()`, and the aggregate eager loaders `loadCount/loadSum/loadAvg/loadMin/loadMax/loadExists` (one query per relation for the whole set).

### Str, Arr, Number

All static utility classes, importable from the main entry:

```typescript
import { Str, Arr, Number as Num } from '@orchestr-sh/orchestr';

Str.studly('user name'); // 'UserName'
Str.slug('Hello World!', '-'); // 'hello-world'
Str.plural('child'); // 'children' - and Str.singular('feet')
Str.is('Model*', 'ModelSaved'); // wildcard checks
Str.random(16); Str.uuid(); Str.ulid();

Arr.get(config, 'database.connections.mysql.host'); // dot notation on arrays and objects
Arr.forget(record, 'a.b'); Arr.set(target, 'a.b', 1);
Arr.only(users, ['id', 'name']); // also: wrap/flatten/divide/keyBy/pluck/first/last/sort/shuffle/random/where/whereIn/toCssClasses
Arr.isList([1, 2]); Arr.isAssoc({ a: 1 });

Num.ordinal(3); // '3rd'
Num.fileSize(2_500_000, 1); // '2.4 MB' - binary units; Num.abbreviate, Num.percentage, Num.spell, Num.clamp, Num.format
```

`Number` intentionally shadows the JS global - alias it on import (`Number as Num`) if that clashes with your code.

### Support Primitives

The small utilities Laravel applications import constantly:

```typescript
import { Benchmark, Conditionable, Fluent, Macroable, Once, Pipeline, Sleep, Timebox } from '@orchestr-sh/orchestr';

// Fluent - attribute bag with property, array and closure-method access
const join = new Fluent({ type: 'left', on: (column: string) => `${column} is not null` });

join.type; // 'left' (magic property read)
join['table'] = 'users'; // array write
join.on('email'); // calls the stored closure
join.__call('where', 'active'); // records `where: 'active'`, returns the bag
join.toJson(); // '{"type":"left","table":"users","where":"active"}' - functions drop out

// Once - one callback, one result
const memo = new Once<string>();

memo.value(() => expensive()); // runs
memo.value(() => expensive()); // the cached result
once(() => expensive(), 'report-key'); // global instance, keyed slot; Once.flush() resets tests

// Sleep - fake-based assertions, no wall-clock cost
Sleep.fake();
await Sleep.for(1).seconds().and(500).milliseconds();

Sleep.assertSleptTimes(1);
Sleep.assertSlept(1_500_000); // microseconds
Sleep.assertSequence([Sleep.for(1).seconds().and(500).milliseconds()]);
Sleep.assertNeverSlept(); // throws here
Sleep.fake(false); // back to real sleeping

// Timebox - a cooperative duration budget
const box = new Timebox(5_000); // microseconds

await box.call(async (t) => {
  while (!t.timedOut) {
    await nextChunk();
  }
});

box.elapsed; // microseconds spent (frozen once the run ends)
box.remaining; // microseconds left
box.return('partial'); // settles an in-flight call() without killing the pending work

// Benchmark - value plus duration
const [result, milliseconds] = Benchmark.value(() => query());

await Benchmark.measureAsync({ fast: a, slow: b }, 10); // { fast: 0.4, slow: 3.1 }

// Conditionable - when/unless on anything
new Collection([1, 2]).when(true, (items) => items.map((n) => n * 2));
when(someObject, condition, (target) => target.patch(), (target) => target.fallback());

// Macroable - runtime methods, bound to the calling instance
class Report extends Macroable {}

Report.macro('title', function (this: Report) {
  return this.constructor.name;
});

Report.hasMacro('title'); // true
Report.flushMacros();

// Pipeline - the generic onion
await new Pipeline(container)
  .send(order)
  .through([RateLimited, 'audit:write,read', (passable, next) => next(passable)])
  .then((passable) => fulfil(passable));
```

`Sleep` is a thenable (await it, or call `.perform()` / `.then(cb)`), because JavaScript has no destructor to sleep in; an interval whose unit was never named (`Sleep.for(5)`) rejects with Laravel's "Unknown duration unit.". `Timebox` pads through `Sleep`, so a faked sleep makes the padding instant and observable. `Pipeline` accepts closures, `handle()`/`__invoke()` objects, `[instance, 'method']` pairs, classes and container binding names (`Name:arg1,arg2` included); `via('process')` changes the method it calls, `pipe()` appends, `thenReturn()` ends the onion with the passable, and `finally()` runs whatever the outcome. Exceptions raised in a pipe or the destination propagate to the caller. The root export `Pipeline` is this generic one; the HTTP middleware loop that `Kernel` and `Router` run is exported as `HttpPipeline` (still `Pipeline` at `@/Routing/Pipeline`).

### Global helpers

Everything is import-based; nothing touches `globalThis`:

| Helper | Behavior |
| --- | --- |
| `config(key?, default?)` | Reads the container's `Config`; no key returns the config instance itself. Throws if no application has been created yet. |
| `env(key, default?)` | Type-coerced `process.env` reads (see Configuration & Environment). |
| `base_path() / storage_path() / resource_path() / routes_path() / lang_path()` | Application-path helpers. |
| `view(name, data)` / `route(name, params)` | View instances, named-route URLs. |
| `session()` / `csrf_token()` / `csrf_field()` | Active request session + CSRF helpers (require StartSession). |
| `cookie()` / `cookie(name, value?, minutes?)` | The application cookie jar, or a cookie built from its defaults (require CookieServiceProvider). |
| `hash(value)` / `encrypt()` / `decrypt()` / `auth(guard?)` / `mail()` / `http()` / `factory(Model, count?)` / `fake(...)` | Pass-throughs to the hashing, encryption, auth, mail, HTTP-client and factory subsystems; `http()` falls back to the process-wide client factory when no application bound one, the others throw a helpful error if their service provider isn't registered. |
| `data_get() / data_set() / value() / tap() / throw_if() / throw_unless() / class_basename()` | Laravel's utility helpers, dot-notation aware. |
| `once(callback, key?)` / `fluent(attributes?)` | The `Once` memo (global instance, keyed by callback identity or `key`; `Once.flush()` clears it) and a `Fluent` attribute bag. |
| `__('key', replacements?)` / `trans(...)` / `trans_choice(key, count)` | Translator lookups with `:name` replacement and count-selected plural forms (see Localization). |
| `optional(value)` | Null-safe proxy: `optional(user).get('profile.bio')`, plus chained property access, `.value`, `.call()`, `.collect()`. |
| `now()` / `today()` | Plain `Date`s (`today()` at local midnight) - there is no Carbon-style chain. |
| `str()` / `arr()` | Return the `Str` / `Arr` classes themselves, e.g. `str().slug('Hello')` - not fluent Stringable objects. |
| `snake_case() camel_case() studly_case() kebab_case() title_case()` | Legacy wrappers over their `Str` equivalents. |

### Facades & import names

Facades are container proxies: `Route`, `DB`, `Event`, `Queue`, `Bus`, `Cache`, `Redis`, `Schedule`, `Session`, `Storage`, `Auth`, `Gate`, `Hash`, `Crypt`, `View`, `Mail`, `Http` and `Lang`. They resolve against the application registered via `Facade.setFacadeApplication(app)` - which the framework does inside `RouteServiceProvider.register()` (it also binds the `'router'` that `Route` and URL generation need). So registering `RouteServiceProvider` lights up every facade, and apps that skip it can call `Facade.setFacadeApplication(app)` by hand.

Because the main entry reserves bare names for core classes (`Event` = abstract event base, `Gate` = the gate service class, `View` = the view instance class, `Config` = the config repository facade object, `Schedule` = the scheduler class, `Mail` = the Testing fake installer, `Http` = the Testing fake installer), several facades are exported **aliased** there, or bare from the `/Facades` subpath:

| Facade | From `'@orchestr-sh/orchestr'` | From `'@orchestr-sh/orchestr/Facades'` |
| --- | --- | --- |
| Event dispatcher | `EventFacade` | `Event` |
| Queue manager | `QueueFacade` | `Queue` |
| Gate | `GateFacade` | `Gate` |
| View factory | `ViewFacade` | *not exported* - use `ViewFacade` |
| Schedule | `ScheduleFacade` | `Schedule` |
| Mail manager | `MailFacade` (bare `Mail` is the fake installer) | `Mail` |
| HTTP client | `HttpFacade` (bare `Http` is the fake installer) | `Http` |
| Bus / Cache / Session / Storage / Auth / Hash / Crypt / Route / DB / Redis | same name | same name |

The `/Facades` entry also exports `EventFake` for typed test fakes. One name to watch: bare `Config` is a facade alias over the container's config repository, while the repository class itself is `ConfigClass` - prefer the `config()` helper for reads (see [Configuration & Environment](#configuration--environment)).

## Configuration & Environment

### Environment files

`new Application(...)` loads environment files right in its constructor - before `boot()`, before any provider runs:

1. `{basePath}/.env` (rename the file with `app.setEnvironmentFile('custom.env')`)
2. `{basePath}/.env.{APP_ENV}` (e.g. `.env.production`, `.env.local`), if it differs

Values already present in the real `process.env` always win over file values (the host environment is authoritative unless you call `Env.load(path, /* overwrite */ true)`), and a missing `.env` is not an error. The file parser understands `export` prefixes, single-quoted literal values, double-quoted values with escapes and multiline strings, inline comments, and `${VAR}` / `${VAR:-fallback}` interpolation.

```bash
# .env
APP_ENV=production
APP_DEBUG=false
APP_KEY=base64:...
DB_HOST=127.0.0.1
```

```typescript
import { env, Env } from '@orchestr-sh/orchestr';

env('DB_HOST'); // '127.0.0.1' - string
env('APP_DEBUG'); // false - 'true'/'false'/'null'/'empty' coerce (case-insensitive); wrap in (true) to keep the literal string
env('NO_SUCH_KEY', 'fallback'); // null returns the default
```

`Env.load(path, overwrite?)`, `Env.get/set/has/forget/parse` are the statics underneath; everything else just reads the resulting `process.env`. Numeric values stay strings - coerce at the call site or with `config` defaults.

The application answers environment questions from these values:

```typescript
app.environment(); // APP_ENV || NODE_ENV || 'production'
app.environment('local', 'feature-*'); // is the current env one of these (wildcards ok)
app.isLocal(); app.isProduction(); app.isTesting();
app.isDebug(); // APP_DEBUG === true
app.version(); // the installed @orchestr-sh/orchestr version
```

### Config files

Keep configuration in a top-level `config/` directory: `config/database.ts`, `config/cache.js` or `config/app.json` each `default`-export an object (or, for JSON, *is* the object) and land under the `database.` / `cache.` / `app.` keys. `app.boot()` loads and deep-merges them over anything registered inline:

```typescript
// config/database.ts
export default {
  default: 'sqlite',
  connections: {
    sqlite: { adapter: 'drizzle', driver: 'sqlite', database: './database.db' },
  },
};
```

```typescript
import { ConfigServiceProvider, config } from '@orchestr-sh/orchestr';

// Inline values work too - and merge with the files (files win):
app.register(new ConfigServiceProvider(app, { app: { name: 'My App' } }));

config('database.connections.sqlite.database'); // './database.db'
config('app.timezone', 'UTC'); // default when unset
```

`boot()` auto-registers a `ConfigServiceProvider` if you never registered one, so file-based config is always live. The repository itself (`ConfigClass`) offers the full dot API: `get/set/has/all/getMany/forget/prepend/push/merge`.

### Caching configuration

```bash
npx orchestr config:cache # compiles config/* into bootstrap/cache/config.json
npx orchestr config:clear # removes the snapshot; files are read again
```

While the snapshot exists the app loads only that (`app.configurationIsCached()`), so edited config files take effect after `config:clear` - there is no staleness detection. The path is overridable with `APP_CONFIG_CACHE`. Because the snapshot is JSON, configs holding closures (e.g. callbacks wired into service classes) cannot be cached; `config:cache` refuses them and lists the offending dot-paths.

### Caching routes

```bash
npx orchestr route:list # table of method, URI, name, action, middleware (--json, --path=)
npx orchestr route:cache # saves the route collection to bootstrap/cache/routes.json
npx orchestr route:clear # removes the snapshot; route files load again
```

While `bootstrap/cache/routes.json` exists (`app.routesAreCached()`, path overridable with `APP_ROUTES_CACHE`), the `RouteServiceProvider` hydrates the router from the snapshot during boot and never imports the route files. Like `config:cache` the snapshot is JSON, so Closure actions, controller class tuples, and inline function middleware cannot be cached - `route:cache` refuses them by name. `optimize` runs the config, route, and view caches together (and skips subsystems the app has not registered); `optimize:clear` removes all three.

### Database setup

The built-in `DatabaseServiceProvider` binds the `'db'` manager from `config('database')`, but does not connect or hand the resolver to Ensembles - a small provider of your own does:

```typescript
import { ServiceProvider, DatabaseManager, Ensemble } from '@orchestr-sh/orchestr';

export class BootDatabaseServiceProvider extends ServiceProvider {
  async boot(): Promise<void> {
    const db = this.app.make<DatabaseManager>('db');
    await db.connection().connect();
    Ensemble.setConnectionResolver(db); // enables Model.query() & friends
  }
}

app.register(DatabaseServiceProvider); // 'db' binding + the drizzle adapter
app.register(BootDatabaseServiceProvider); // connect & wire Ensembles
```

### Service Providers

```typescript
import { ServiceProvider } from '@orchestr-sh/orchestr';

export class AppServiceProvider extends ServiceProvider {
  register(): void {
    this.app.singleton('myService', () => new MyService());
  }

  async boot(): Promise<void> {
    // Bootstrap code
  }
}
```

## Service Container

The container is the framework's IoC core - Laravel's `Illuminate\Container` API, adapted to TypeScript classes and `reflect-metadata`. Every `Application` *is* a container, so these calls work directly on `app`.

### Registering and resolving

```typescript
app.bind(ReportService, ReportService);        // fresh instance per make()
app.singleton(Logger, FileLogger);             // one shared instance
app.instance('config', new Config(values));    // register a live object
app.alias(Logger, 'log');                      // make('log') resolves Logger

const service = app.make<ReportService>(ReportService);
const withOverrides = app.makeWith(ReportService, { logger: spare }); // by name
const built = app.build((container) => new ReportService(container.make(Logger)));
```

Constructor dependencies are injected by reflected type (`design:paramtypes`, emitted for decorated classes such as `@Injectable()`), by parameter name for explicit overrides, and by declared defaults for optional/nullable parameters. Untyped parameters of an undecorated class stay `undefined`, so `make(SomeCommand, [app])` keeps working positionally too.

### Contextual bindings

```typescript
app.when(ReportService).needs(Logger).give(FileLogger);   // only for ReportService
app.when(ReportService).needs(Logger).giveTagged('logs'); // every 'logs'-tagged service
app.when(Mailer).needs('$timeout').giveConfig('mail.timeout');
app.when([A, B]).needs(C).give(() => new C('ready'));     // consumers/needs accept arrays
```

Contextual rules apply to the class currently on the build stack, so `make(Logger)` anywhere else still returns the default binding, and the contextual instance never leaks into the shared cache.

### Tags

```typescript
app.tag([SummaryReport, ChartsReport], 'reports');
app.tagged('reports');                                  // resolves both members
app.tagged('reports', (abstract, c) => c.make(abstract)); // custom resolver
```

### Extension, rebinding, and resolving hooks

```typescript
app.extend(CacheManager, (manager, container) => manager.store('redis'));
app.rebinding('config', (container, config) => container.make(Repository).setConfig(config));
app.afterResolving(MailChannel, (channel) => channel.pretend());
app.resolving('*', (instance) => log(instance)); // also: resolving(callback) globally
```

`extend()` closures decorate every fresh build (and any instance already registered); `rebinding()` callbacks fire when an already-resolved abstract is registered again through `bind()`/`instance()`/`extend()` - Laravel fires them with the newly built instance.

### Scoped instances

```typescript
app.scoped(RequestContext, () => new RequestContext());
```

Scoped bindings behave like singletons until `forgetScopedInstances()` runs - the HTTP kernel does that at the end of every request, and `flush()` drops them with everything else, so scopes reset between requests and test cases. `forgetInstance(abstract)` and `forgetInstances()` clear the instance cache at other granularities.

### Callable injection

```typescript
app.call((logger: Logger) => logger.log('hi'));      // closures
app.call([UserController, 'store']);                 // class tuple (constructed by the container)
app.call('UserController@store');                    // string form (name must be bound)
app.call('InvoiceAction');                           // bound class strings dispatch __invoke
app.call({ __invoke: (bus: Dispatcher) => bus.dispatch() }); // objects with __invoke
app.call('Handler', {}, 'handle');                   // explicit default method
app.call([Controller, 'store'], { logger: spare });  // named or positional overrides
```

Parameters resolve by explicit override first, then by reflected type through the container (with contextual bindings applying, because the target class is pushed onto the build stack), then by declared defaults. `factory(abstract)` returns a reusable resolver closure, and `wrap(closure)` defers a closure's injection until it runs.

### Introspection

`bound(abstract)`, `resolved(abstract)`, `currentlyResolving()`, `getAlias(abstract)`, and `flush()` round out the API.

## API Reference

### Ensemble Methods

```typescript
// Query
User.query()              // Get query builder
User.find(id)             // Find by primary key (or findMany with a list of keys)
User.findOrFail(id)       // Find or throw error
User.findOr(id, () => …)  // Find, or answer with the callback's result
User.findMany(ids)        // One whereIn read; empty keys never query
User.findOrNew(id)        // Find, or a model carrying that key
User.all()                // Get all records
User.create(data)         // Create and save
User.firstOrCreate(attrs, values)   // First match, or write the merge
User.createOrFirst(attrs, values)   // Write first, read the row the index refused
User.updateOrCreate(attrs, values)  // First match (updated) or create
User.incrementOrCreate(attrs, column, default, step, extra) // Count on, or start the count
User.firstOrNew(attrs, values)      // First match, or an unsaved instance
User.createQuietly(attrs)           // Create with no events anywhere
User.forceCreate(attrs)             // Create past the fillable list
User.forceCreateQuietly(attrs)      // ...and silent
User.upsert(rows, uniqueBy, update) // One conflict statement, timestamps woven in
User.firstWhere(column, operator, value)
User.sole()               // Exactly one row, or an exception
User.value('name')        // One column off the first row
User.valueOrFail('name')  // ...or the exception, when there is no row
User.pluck('email')       // One column off every row (optionally keyed)
User.destroy(ids)         // Delete each keyed model, events and all
User.forceDestroy(ids)    // ...and hard, even for trashed rows of soft-deleting models
User.truncate()           // Empty the table
User.onWriteConnection()  // Begin querying flagged for the write handle
User.withoutEvents(async () => …)   // No model fires a lifecycle event inside
User.withoutTouching(async () => …) // This class's owner rows are never touched inside
User.withoutTouchingOn([User, Team], async () => …) // ...for several classes
User.isIgnoringTouch()    // Whether touches are switched off for the class right now

// Instance methods
user.setAttribute(k, v)   // Mutate a tracked attribute (fill({...}) for many)
user.save()               // Save changes
user.saveOrFail()         // Save inside a transaction, throw if it was refused
user.saveQuietly()        // Save with nobody notified
user.saveOrIgnore()       // A unique conflict answers false instead of throwing
user.update({ name })     // Fill, then save
user.updateOrFail({ name })  // ...inside a transaction
user.updateQuietly({ name }) // ...and silent
user.delete()             // Delete record
user.deleteOrFail()       // Delete inside a transaction, throw if it was refused
user.deleteQuietly()      // Delete with nobody notified
user.pushQuietly()        // ...and the same for the model-plus-relations write
user.replicateQuietly()   // An unsaved copy, no events
user.refresh()            // Reload this instance and its loaded relations
user.refreshForUpdate()   // ...while locking the row (FOR UPDATE, per dialect)
user.fresh()              // What the table holds now, as its own instance
user.increment('votes', 2)// The row does the arithmetic; memory follows
user.decrement('votes')   // ...and back down again
user.incrementEach({ votes: 2, views: 5 }) // Several columns, one atomic statement
user.decrementEach({ votes: 1 })           // ...and down together
user.touch()              // Stamp updated_at, and nothing else
user.replicate(['email']) // An unsaved copy minus the key and the named columns
user.push()               // Save the model and every loaded relation
user.is(other)            // Same class, same key
user.forceFill({ id: 7 }) // Fill past the guarded lists, once
user.withoutTimestamps(async () => user.save())  // Leave the clock alone
user.withoutEvents(async () => user.save())      // Nobody is notified
user.unguard((model) => model.fill({ id: 7 }))   // Mass assignment off, briefly
user.preventLazyLoading() // Reading an unloaded relation becomes an error
user.shouldBeStrict()     // ...and reporting silently dropped attributes
user.qualifyColumn('id')  // 'users.id' - qualified names pass through
user.qualifyColumns(['id', 'posts.user_id'])
user.getQualifiedKeyName()// 'users.id' - the key with its table in front
user.setKeyName('uuid')   // Name this instance's key column
user.setTable('users_2026')// ...and the table it reads and writes
user.setConnection('reporting') // ...and the connection it resolves through
user.getConnectionName()  // Which one that is, by name
user.setIncrementing(false) // The caller names rows; the sequence does not
user.setPerPage(25)       // Default page size for this model's queries

// Serialization
user.makeHidden(['token'])// Out of toObject()/toJSON()
user.makeVisible(['token'])
user.append('full_name')  // Add an accessor to the serialized form
user.getAppends()         // ...and what it carries now
user.only(['id', 'name']) // The serialized form, narrowed
user.except(['email'])    // The serialized form, minus
user.getOriginal('name')  // The value that was read
user.getChanges()         // What the last write put in the table
user.wasChanged('name')   // ...and whether a column was one of them
user.isClean()            // Nothing waiting to be written
user.toJson()             // The serialized form as a JSON string
user.toPrettyJson()       // ...indented

// Relationships
user.load('posts')        // Eager load onto this model, one query per level
user.load('posts.comments')            // ...nested paths included
user.load({ posts: (q) => q.getQuery().where('published', true) }) // ...and constrained
user.loadMissing('posts.comments')     // ...skipping what is already loaded
user.loadCount('posts')   // Lazy load an aggregate of a relationship
user.loadMorph('commentable', { Post: ['author'], Video: ['views'] }) // ...through the type column
user.toObject()           // Convert to plain object
```

### Query Builder Methods

```typescript
.where(column, value)
.where(column, operator, value)
.orWhere(column, value)
.whereIn(column, array)
.whereBetween(column, [min, max])
.whereNull(column)
.whereColumn(first, operator, second)  // Compare two columns
.orWhereColumn(first, operator, second)
.whereExists(subQuery)                 // Correlated sub-select
.whereNotExists(subQuery)
.orWhereExists(subQuery)
.where((query) => query.where(...))    // Grouped (nested) clauses in parentheses
.whereNot(column, operator, value)     // ...and their negations
.orWhereNot(column, operator, value)
.whereAll(columns, operator, value)    // Every / any / none of the columns match
.whereAny(columns, operator, value)
.whereNone(columns, operator, value)
.orWhereAll(columns, operator, value)  // ...each with an "or" form
.whereLike(column, value, caseSensitive) // Per-driver case (in)sensitive matching
.whereNotLike(column, value, caseSensitive)
.whereNullSafeEquals(column, value)    // NULL compares equal to NULL
.whereBetweenColumns(column, [a, b])   // Bounds spelled as columns...
.whereValueBetween(value, [a, b])      // ...or a value between two columns
.whereIntegerInRaw(column, ids)        // Inlined integers, no bindings at all
.whereRowValues([a, b], '=', [1, 2])   // Tuple-to-tuple comparison
.whereDate(column, operator, value)    // Date/time/day/month/year parts
.whereTime(column, operator, value)    // ...each with an "or" form too
.whereJsonContains('data->tags', value) // JSON predicates, per driver
.whereJsonOverlaps('data->tags', array)
.whereJsonContainsKey('data->key')
.whereJsonLength('data->array', '>', 2)
.whereFullText(columns, value, options) // MATCH ... AGAINST / @@ tsquery
.selectSub(subQuery, as)               // Scalar sub-select as a column
.selectExpression(expression, as)      // A raw expression under an alias
.joinSub(subQuery, as, first, operator, second) // Sub-selects as join targets
.leftJoinSub(rightJoinSub, crossJoinSub) // ...in every direction
.joinWhere(table, first, operator, value) // A join condition against a value
.crossJoin(table)
.joinLateral(subQuery, as)             // Lateral joins (MySQL, PostgreSQL)
.union(subQuery)                       // Compound selects; orders/limits after
.unionAll(subQuery)                    // ...this apply to the whole union
.orderByRaw(sql, bindings)             // Raw ordering expressions
.inRandomOrder(seed)                   // RANDOM()/RAND(seed)
.inOrderOf(column, values)             // CASE-driven "keep this order"
.reorderDesc(column)                   // Drop the orders, sort one column down
.groupByRaw(sql, bindings)             // Group by an expression
.havingRaw(sql, bindings)              // Raw havings, with "or" forms
.havingBetween(column, [min, max])     // Ranges, nulls, and their "or" variants
.havingNull(column)
.havingNotNull(column)
.forceIndex(index)                     // Index hints (MySQL fully, SQLite force)
.useIndex(index)
.ignoreIndex(index)
.lock('update' | 'share')              // Row locks where the engine has them
.lockForUpdate()
.lockForNoKeyUpdate()                  // PostgreSQL's lighter write lock
.sharedLock()
.useWritePdo()                         // Read the write connection for this query
.insertUsing(columns, selectQuery)     // Insert the rows a select produces
.insertOrIgnoreUsing(columns, query)   // ...skipping rows an index refuses
.insertOrIgnore(rows)                  // Conflict-free rows only, affected count back
.explain()                             // The driver's own execution plan
.rawValue(expression, bindings)        // One computed value, straight off the server
.dump()                                // SQL + bindings to the console, nothing run
.dumpRawSql()                          // ...interpolated
.dd()                                  // Dump, then halt with QueryHaltedAfterDump
.ddRawSql()                            // ...interpolated, and halt
.cloneWithout(clauses)                 // A copy with whole clause groups dropped
.cloneWithoutBindings(groups)          // ...or just their bindings
.whereVectorSimilarTo(column, vector, minSimilarity, order) // Cosine similarity search
.whereVectorDistanceLessThan(column, vector, maxDistance)   // ...by distance bound
.orWhereVectorDistanceLessThan(column, vector, maxDistance)
.selectVectorDistance(column, vector, as)                   // Distance as a column
.orderByVectorDistance(column, vector)                      // Nearest rows first
.orderBy(column, direction)
.limit(number)
.offset(number)
.join(table, first, operator, second)
.groupBy(column)
.having(column, operator, value)
.select(columns)
.count()
.sum(column)
.avg(column)
.min(column)
.max(column)
.has('comments')                       // Relationship existence filters
.whereHas('comments', (query) => query.where('approved', true))
.whereRelation('comments', 'approved', true)
.whereBelongsTo(user)
.withCount('comments')                 // Relationship aggregates
.withSum('comments', 'votes')
.withExists('comments')
.firstWhere(column, operator, value)   // The one-row reads
.find(id, columns)                     // Keys in, models out (or the exception)
.findOrFail(id, columns)               // ...and it names the keys it missed
.findOr(id, columns, callback)         // ...or answers with the callback
.findMany(ids, columns)                // Empty keys never touch the database
.firstOr(callback)                     // The first row, or the callback
.firstOrFail(columns)                  // The first row, or the exception
.sole(columns)                         // Exactly one row, or an exception
.soleValue(column)                     // One column off the one row
.value(column)                         // One column off the first row
.valueOrFail(column)                   // ...or the exception, when there is none
.pluck(column, key)                    // One column off every row, cast-applied
.modelKeys()                          // Just the keys, off the base query
.all(columns)                          // Everything the (scoped) query matches
.get(columns)                          // Models: hydrated, eager-loaded, aggregated
.getModels(columns)                    // ...hydrated only, no eager loads
.getModel()                            // The model instance being queried
.getQuery()                            // The plain builder behind it
.toBase()                              // ...with scopes applied; rows, not models
.with('posts:id')                      // Nested lists, dot paths, ':' selects
.withOnly(relations)                   // Replace the eager loads, keep the query
.without('posts')                      // Take one eager load back off
.withoutEagerLoads()                   // ...or all of them
.getEagerLoads()                       // The name => constraint map as it stands
.setEagerLoads(map)                    // ...and set it wholesale
.withAttributes({ role: 'admin' })     // Hydrate with defaults, constrain too
.withCasts({ payload: 'array' })       // Query-time casts on the hydrated rows
.chunk(size, (models, page) => …)      // Ordered pages, stopped by `false`
.chunkById(size, cb)                   // Keyset pages - stable under inserts
.each(cb, size)                        // One model at a time, chunked underneath
.lazy(size)                            // A LazyCollection; pages pulled on demand
.lazyById(size)                        // ...walking the key, not the offset
.cursor()                              // One statement, rows hydrated as pulled
.increment(column, amount, extra)      // The row does the arithmetic
.decrement(column, amount, extra)
.incrementEach({ votes: 2, views: 5 }, extra) // Several columns, one statement
.decrementEach({ votes: 1 }, extra)    // ...and down together
.upsert(rows, uniqueBy, update)        // One conflict statement, timestamps woven in
.updateOrInsert(attrs, values)         // Write the described row, or refresh the matches
.createQuietly(attrs)                  // Create through this builder, no events fired
.forceCreate(attrs)                    // Create past the fillable lists
.forceCreateQuietly(attrs)             // ...and silent
.firstOrCreate(attrs, values)          // The find-or-write family, on this query
.firstOrNew(attrs, values)             // ...built, but left unsaved
.createOrFirst(attrs, values)          // Write first, read back on a conflict
.updateOrCreate(attrs, values)         // First match (updated) or create
.incrementOrCreate(attrs, column, default, step, extra) // Count on the match or seed it
.touch(column)                         // Stamp every matching row's clock
.destroy(keys)                         // Delete each keyed model, events and all
.forceDestroy(keys)                    // ...and hard, trashed rows included
.withSavepointIfNeeded(async () => …)  // Run in a savepoint when a transaction is open
.truncate()                            // Empty the table
.toSql()                  // Compiled statement, with bindings separate
.toRawSql()               // Same statement with bindings interpolated in, for debugging only
```

The advanced where families all compile per driver, so the statement keeps its shape and only the SQL changes. `whereAny`, `whereAll` and `whereNone` build parenthesized groups (`whereNone` adds the `NOT`), `whereNot` negates a clause or a whole nested group, `whereLike` asks the grammar for its case handling (`GLOB` on SQLite, `LIKE BINARY` on MySQL, `ILIKE`/`::text` casts on PostgreSQL), `whereNullSafeEquals` uses each dialect's NULL-tolerant operator, and `whereDate`/`whereTime`/`whereDay`/`whereMonth`/`whereYear` run through `strftime`, the MySQL extraction functions, or PostgreSQL casts and `extract`. The JSON predicates (`whereJsonContains`, `whereJsonOverlaps`, `whereJsonContainsKey`, `whereJsonLength`, each with a `whereJsonDoesnt...` twin) bind exactly what their driver's JSON functions expect, and `whereFullText` compiles `MATCH ... AGAINST` on MySQL/MariaDB and `to_tsvector(...) @@ ...tsquery` on PostgreSQL; a driver without the feature throws when the statement compiles rather than emitting SQL the server would reject:

```typescript
await DB.table('posts')
  .whereAny(['title', 'body'], 'like', '%orchestr%')
  .whereNone(['status'], 'archived')
  .whereJsonContains('meta->tags', 'release')
  .whereJsonLength('meta->tags', '>', 1)
  .whereDate('created_at', '>=', '2026-01-01')
  .get();

await DB.table('users')
  .joinSub(DB.table('posts').select('user_id').where('votes', '>', 100), 'loud', 'loud.user_id', '=', 'users.id')
  .select('users.name', 'loud.user_id')
  .get();

await DB.table('users').select('name').where('role', 'admin').union(DB.table('staff').select('name')).orderBy('name').get(); // order/limit apply to the whole union
await DB.table('tags').insertUsing(['post_id', 'name'], DB.table('drafts').select('post_id', 'name'));
await DB.table('users').where('id', 1).lockForUpdate().get(); // FOR UPDATE / LOCK IN SHARE MODE on MySQL/PostgreSQL; a no-op on transaction-locked SQLite
```

### Schema Methods

```typescript
schema.create(table, callback)      // Create new table
schema.table(table, callback)       // Modify existing table
schema.drop(table)                  // Drop table
schema.dropIfExists(table)          // Drop table if exists
schema.rename(from, to)             // Rename table
schema.hasTable(table)              // Check if table exists
schema.hasColumn(table, column)     // Check if column exists
schema.disableForeignKeyConstraints() // Switch constraint checking off
schema.enableForeignKeyConstraints()  // ...and back on
schema.withoutForeignKeyConstraints(callback) // Run a callback with them off
schema.ensureVectorExtensionExists(schema)    // Install pgvector (PostgreSQL only)
schema.getPrefix()                            // The configured table prefix
schema.getGrammar()                           // The resolved schema grammar
```

### Blueprint Column Types

```typescript
table.id()                          // Auto-increment big integer
table.increments(column)            // Auto-increment integer
table.tinyIncrements(column)        // Auto-increment tiny integer
table.smallIncrements(column)       // Auto-increment small integer
table.mediumIncrements(column)      // Auto-increment medium integer
table.bigIncrements(column)         // Auto-increment big integer
table.char(column, length)          // CHAR
table.string(column, length)        // VARCHAR
table.tinyText(column)              // TINYTEXT / text
table.text(column)                  // TEXT
table.mediumText(column)            // MEDIUMTEXT
table.longText(column)              // LONGTEXT
table.integer(column)               // INTEGER
table.mediumInteger(column)         // MEDIUMINT (MySQL) / INTEGER
table.bigInteger(column)            // BIGINT
table.smallInteger(column)          // SMALLINT
table.tinyInteger(column)           // TINYINT
table.unsignedInteger(column)       // unsigned integer family (tiny/small/medium/big)
table.decimal(column, precision, scale)
table.float(column, precision, scale)
table.double(column, precision, scale)
table.boolean(column)               // BOOLEAN
table.date(column)                  // DATE
table.datetime(column, precision)   // DATETIME
table.dateTimeTz(column, precision) // DATETIME with time zone
table.time(column, precision)       // TIME
table.timeTz(column, precision)     // TIME with time zone
table.timestamp(column, precision)  // TIMESTAMP
table.timestampTz(column, precision) // TIMESTAMP with time zone
table.year(column)                  // YEAR (MySQL) / integer
table.timestamps(precision)         // created_at & updated_at
table.timestampsTz(precision)       // the same pair, timezone-carrying
table.nullableTimestamps(precision) // alias of timestamps()
table.nullableTimestampsTz()        // alias of timestampsTz()
table.json(column)                  // JSON
table.jsonb(column)                 // JSONB
table.uuid(column)                  // UUID
table.enum(column, values)          // ENUM
table.set(column, values)           // MySQL SET (other drivers refuse)
table.binary(column)                // BINARY
table.ipAddress(column)             // VARCHAR(45) / inet
table.macAddress(column)            // VARCHAR(17) / macaddr
table.geometry(column, subtype, srid) // spatial geometry column
table.geography(column, subtype, srid) // spatial geography column
table.computed(column, expression)  // refuses with the virtualAs/storedAs advice
table.rawColumn(column, definition) // verbatim definition fragment
table.rememberToken()               // remember_token VARCHAR(100)
table.softDeletes(column)           // deleted_at timestamp
table.softDeletesTz(column)         // deleted_at timestamp with time zone
table.softDeletesDatetime(column)   // deleted_at datetime
table.ulid(column)                  // 26 character identifier
table.vector(column, dimensions)    // VECTOR column (pgvector / MariaDB)
table.foreignId(column)             // unsigned big integer, for constrained()
table.foreignUuid(column)           // uuid foreign key column
table.foreignUlid(column, length)   // 26 character foreign key column
table.foreignIdFor(model, column)   // foreign key column derived from a model
table.foreignUuidFor(model, column) // the same, uuid keyed
table.foreignUlidFor(model, column) // the same, ulid keyed
table.morphs(name)                  // <name>_type + <name>_id + index
table.nullableMorphs(name)          // the pair, nullable
table.numericMorphs(name)           // explicit identifier families:
table.uuidMorphs(name)              //   numeric, uuid and ulid pairs
table.ulidMorphs(name)              //   each with their covering index
table.nullableNumericMorphs(name)   // ...and the nullable variants
```

### Blueprint Key and Change Methods

```typescript
table.index(columns, indexName)     // Add an index
table.unique(columns, indexName)    // Add a unique index
table.fullText(columns, indexName)  // Add a full-text index (MySQL/PostgreSQL)
table.spatialIndex(columns, name)   // Add a spatial index (MySQL/PostgreSQL)
table.rawIndex(expression, name)    // Add an index over a raw expression
table.vectorIndex(column, indexName) // Add a cosine vector index
table.primary(columns)              // Add a composite primary key
table.foreign(columns, name)        // Add a foreign key constraint
table.create()                      // Mark the blueprint as a table creation
table.temporary()                   // CREATE TEMPORARY TABLE
table.charset(charset)              // MySQL table character set
table.collation(collation)          // MySQL table collation
table.engine(engine)                // MySQL table storage engine
table.after(column, callback)       // Add the callback's columns after a column
table.drop()                        // Drop the table
table.dropIfExists()                // Drop the table if it exists
table.rename(to)                    // Rename the table
table.dropColumn(column)            // Drop column(s)
table.dropTimestamps(column)        // Drop created_at / updated_at
table.dropTimestampsTz()            // Drop the timezone-carrying pair
table.dropSoftDeletes(column)       // Drop deleted_at
table.dropSoftDeletesTz(column)     // Drop the timezone-carrying column
table.dropRememberToken()           // Drop remember_token
table.dropMorphs(name)              // Drop the pair and its index
table.dropIndex(columns)            // Drop an index by name or columns
table.dropUnique(columns)           // Drop a unique index
table.dropFullText(columns)         // Drop a full-text index
table.dropSpatialIndex(columns)     // Drop a spatial index
table.dropVectorIndex(columns)      // Drop a vector index
table.dropForeign(columns)          // Drop a foreign key
table.dropConstrainedForeignId(column) // Drop the constraint, then the column
table.dropConstrainedForeignIdFor(model, column) // ...named after a model
table.dropPrimary()                 // Drop the primary key
table.renameIndex(from, to)         // Rename an index
table.renameColumn(from, to)        // Rename a column
table.change(column)                // Redefine existing column(s)
table.getColumns()                  // Columns the blueprint adds
table.getCommands()                 // Commands the blueprint carries
table.getState()                    // Deterministic snapshot of both
table.getPrefix()                   // The configured table prefix
table.toSql(grammar)                // The statements build() will run
table.build(grammar, connection)    // Execute them
```

### Relationship Methods

```typescript
// HasOne, HasMany, BelongsTo
.get()                    // Execute query
.first()                  // Get first result
.create(data)             // Create related model
.where(column, value)     // Add constraint

// BelongsToMany
.attach(ids)              // Attach related models
.detach(ids)              // Detach related models
.sync(ids)                // Sync relationships
.toggle(ids)              // Toggle relationships
.wherePivot(column, value) // Query pivot table
.updateExistingPivot(id, data) // Update pivot data

// All relationships
.with('relation')         // Eager load
.with(['relation1', 'relation2'])
.with({ relation: (q) => q.where(...) })
.with({ posts: ['comments'] }) // ...nested lists and dot paths alike
.with('relation:columns') // ...projecting the relation's columns

// On the model query, for any relationship
.has('relation')          // Keep rows the relation has rows for
.doesntHave('relation')   // ...and the inverse
.whereHas('relation', (q) => q.where(...)) // ...constrained by the related query
.whereRelation('relation', 'column', value) // ...by a single column
.whereBelongsTo(model)    // ...by the related model of an inverse relation
.withCount('relation')    // Eager load an aggregate of the relation
.loadCount('relation')    // ...onto models you already have

// On models you already have - the same eager machinery, keyed by their ids
user.load('relation')                // one select per relation level, nested included
user.loadMissing('relation.nested')  // ...only for what the model does not carry
user.loadMorph('morphTo', { Post: ['relations'], Video: ['other'] }) // ...per morph type
```

### Available Relationships

- `HasOne` - One-to-one
- `HasMany` - One-to-many
- `HasOneThrough` - One-to-one through an intermediate model
- `HasManyThrough` - One-to-many through an intermediate model
- `BelongsTo` - Inverse of HasOne/HasMany
- `BelongsToMany` - Many-to-many
- `MorphOne` - Polymorphic one-to-one
- `MorphMany` - Polymorphic one-to-many
- `MorphTo` - Inverse of MorphOne/MorphMany
- `MorphToMany` - Polymorphic many-to-many
- `MorphedByMany` - Inverse of MorphToMany

### CLI Commands

All commands run via `npx orchestr` (or `orchestr` when installed globally). The kernel parses `command arg1 arg2 --key=value --flag` generically, so options below are `--key=value` pairs or bare `--flags`, and `[bracketed]` items are positional arguments.

| Command | Does |
| --- | --- |
| `migrate` | Run pending migrations (`--step`, `--seed`, `--force`, `--pretend`, `--path=`) |
| `migrate:install` | Create the migrations repository table |
| `migrate:rollback` | Roll back the last batch |
| `migrate:reset` | Roll back all migrations |
| `migrate:refresh` | Reset and re-run all migrations |
| `migrate:fresh` | Drop all tables and re-migrate |
| `migrate:status` | Show each migration's status |
| `make:migration <name>` | New migration stub (`--create` + `--table=users` for a create stub, `--table` alone for an update stub) |
| `db:seed` | Run `DatabaseSeeder` (`--class=UserSeeder` for one seeder) |
| `make:seeder <name>` | New seeder class |
| `make:model <name>` | New Ensemble model in `app/Models` (`--migration`/`-m`, `--factory`/`-f`, `--seed`/`-s`, `--pivot`/`-p` + `--table=`, `--all`; matching companions generated too) |
| `make:request <name>` | New form request in `app/Http/Requests` |
| `make:middleware <name>` | New middleware in `app/Http/Middleware` |
| `make:provider <name>` | New service provider in `app/Providers` |
| `make:observer <name>` | New observer in `app/Observers` (`--model=Post` to type the hooks) |
| `make:policy <name>` | New policy in `app/Policies` (`--model=Post` for the model-bound verbs) |
| `make:factory <name>` | New factory in `database/factories` (`--model=` or the `PostFactory`-pairs-with-`Post` convention) |
| `make:resource <name>` | New JSON resource in `app/Http/Resources` (`--collection` for a ResourceCollection, `--json-api` for a JsonApiResource) |
| `make:collection <name>` | New ResourceCollection wired to its `<Name>Resource` |
| `make:rule <name>` | New invokable validation rule in `app/Rules` |
| `make:command <name>` | New console command in `app/Console/Commands` (`--command=` to name the signature) |
| `make:test <name>` | New test in `tests/Feature` (`--unit` for `tests/Unit`) |
| `make:mail <name>` | New mail class in `app/Mail` |
| `make:notification <name>` | New notification class in `app/Notifications` |
| `make:cast <name>` | New custom cast in `app/Casts` |
| `make:channel <name>` | New broadcast channel class in `app/Broadcasting` |
| `make:exception <name>` | New exception class in `app/Exceptions` |
| `make:enum <name>` | New enum in `app/Enums` |
| `make:interface <name>` | New interface in `app/Contracts` |
| `make:trait <name>` | New trait-as-mixin in `app/Traits` |
| `make:class <name>` | New plain class (at the `app/` root, or in subdirectories named in the input) |
| `make:event <name>` | New event class |
| `make:listener <name>` | New listener (`--event=EventName`, `--queued`) |
| `make:controller <name>` | New controller in `app/Http/Controllers` (`--path=` to override) |
| `event:list` | List registered events (`--event=` to filter) |
| `event:cache` | Discover and cache events & listeners |
| `event:clear` | Clear the cached events |
| `make:job <name>` | New job class (`--sync` for a synchronous job) |
| `queue:work [connection]` | Worker daemon (`--queue=high,default`, `--tries=3`, `--timeout=90`, `--sleep=3`, `--once`, `--stop-when-empty`, `--max-jobs=`, `--max-time=`, `--memory=`, `--rest=`) |
| `queue:listen [connection]` | Supervisor that respawns `queue:work` (`--watch=src,app` restarts on file changes) |
| `queue:restart` | Gracefully restart all workers |
| `queue:failed` | List failed jobs |
| `queue:retry <id>` | Retry one (`all` for every failed job) |
| `queue:forget <id>` | Delete one failed job |
| `queue:flush` | Delete all failed jobs |
| `queue:clear [connection]` | Delete every job on a queue (`--queue=default`) |
| `queue:monitor [queues]` | Alert when queue size exceeds `--max` (default 1000) |
| `queue:table` | Create the jobs table migration |
| `queue:failed-table` | Create the failed_jobs table migration |
| `queue:batches-table` | Create the job_batches table migration |
| `queue:prune-batches` | Prune stale batches (`--hours=24`, `--unfinished`, `--cancelled`) |
| `queue:prune-failed` | Prune old failed jobs (`--hours=48`) |
| `cache:clear [store]` | Flush the cache (default store, or e.g. `cache:clear redis`) |
| `cache:forget <key> [store]` | Forget one key |
| `cache:table` | Create the cache table migration |
| `session:table` | Create the sessions table migration |
| `session:garbage-collect` | Run the session garbage collector |
| `notifications:table` | Create the notifications table migration |
| `lang:publish` | Copy the default language files into `lang/{locale}` (`--locale=`, `--force`) |
| `config:cache` | Compile `config/*` into `bootstrap/cache/config.json` |
| `config:clear` | Remove the configuration snapshot |
| `route:list` | Method, URI, name, action, and middleware per route (`--json`, `--path=`) |
| `route:cache` | Save the route collection into `bootstrap/cache/routes.json` |
| `route:clear` | Remove the route snapshot |
| `optimize` | Run the config, route, and view caches in one shot |
| `optimize:clear` | Remove all three caches |
| `key:generate` | Write a fresh `APP_KEY` into `.env` (`--show` to print only, `--force` to replace) |
| `storage:link` | Symlink `public/storage` to the public disk (idempotent; `--force` replaces) |
| `serve` | Start the HTTP kernel (`--host=127.0.0.1`, `--port=8000`) |
| `about` | Version, environment, and cache/database/queue/filesystem/session drivers |
| `db:wipe` | Drop every table (confirms; `--force` non-interactively) |
| `db:monitor` | Health of the database, cache, and queue connections (`--database=`) |
| `model:show <model>` | Table, attributes, casts, relations, and row count for an Ensemble |
| `schedule:run` | Run all due tasks (your single crontab line) |
| `schedule:work` | Long-running minute loop around `schedule:run` |
| `schedule:list` | Registered tasks and next run times (`--timezone=`) |
| `schedule:test [task]` | Run one task immediately |
| `make:view <name>` | New view template under `resources/views` |
| `view:cache` | Compile all Blade-compatible views up front |
| `view:clear` | Delete the compiled views |

The deploy commands (`deploy:login`, `deploy:init`, `deploy:server`, `deploy`, `deploy:status`, `deploy:env`, `deploy:rollback`, `deploy:provision`) are registered alongside these - see [Deploying](#deploying).

Destructive commands (`db:wipe`, replacing an existing key with `key:generate`, `storage:link --force` over a foreign path) prompt for confirmation interactively and refuse to run without `--force` in non-interactive sessions (CI, piped output).

## Queue System

Orchestr provides a powerful queue system for deferring time-intensive tasks. Jobs can be pushed to various drivers (sync, database, redis, sqs, null), retried on failure, organized into chains and batches, and monitored through a comprehensive CLI.

### Configuration

Create a queue configuration in your application:

```typescript
import { QueueServiceProvider } from '@orchestr-sh/orchestr';

app.register(new QueueServiceProvider(app));

// Configure in ConfigServiceProvider
{
  queue: {
    default: 'database',
    connections: {
      sync: {
        driver: 'sync',
      },
      database: {
        driver: 'database',
        table: 'jobs',
        queue: 'default',
        retry_after: 90,
        after_commit: false,
      },
      redis: {
        driver: 'redis',
        connection: 'default', // Redis connection name on the shared redis service
        queue: 'default',
        retry_after: 90,
        after_commit: false,
        prefix: 'orchestr', // key prefix for lists / sorted sets / payload hash
        // ioredis connection options (used when the redis service is not registered):
        host: '127.0.0.1',
        port: 6379,
        password: undefined,
        db: 0,
      },
      sqs: {
        driver: 'sqs',
        key: process.env.AWS_ACCESS_KEY_ID, // optional; falls back to the ambient credential chain
        secret: process.env.AWS_SECRET_ACCESS_KEY,
        token: process.env.AWS_SESSION_TOKEN,
        prefix: 'https://sqs.us-east-1.amazonaws.com/your-account-id',
        queue: 'default',
        suffix: undefined, // appended to every queue name (before .fifo)
        region: 'us-east-1',
        after_commit: false,
        // Optional driver knobs (defaults shown):
        visibility_timeout: undefined, // leave the queue's own AWS setting in force
        wait_time_seconds: 0, // long-poll window for pop()
        retention_period: 1209600, // message-retention window used for delay validation
        queue_attributes: { high: { visibility_timeout: 120, wait_time_seconds: 5 } },
      },
    },
    failed: {
      driver: 'database',
      database: 'sqlite',
      table: 'failed_jobs',
    },
    batching: {
      database: 'sqlite',
      table: 'job_batches',
    },
  },
}
```

### Redis Driver

The `redis` driver stores available jobs in per-queue lists, delayed jobs in a
sorted set scored by their availability time, and in-flight jobs in a sorted
set scored by a `retry_after` deadline - so a crashed worker's job is
automatically recovered once its reservation expires. The pop (promoting due
delayed jobs, recovering expired reservations, and reserving the next job)
runs as a single atomic Lua script, guaranteeing two workers never receive the
same job.

`ioredis` is an optional peer dependency. Install it only when you use the
redis connection:

```bash
npm install ioredis
```

When the shared [Redis](#redis-connections) service is registered
(`RedisServiceProvider`), the driver runs through the `redis` manager and the
connection's `connection` key selects the named Redis connection; a queue
disconnect never closes a client other features are using. Without the Redis
service it self-connects from the host/port/password/db options above.

```typescript
import { RedisQueueDriver } from '@orchestr-sh/orchestr';

// Or register it explicitly with your own client (handy for tests):
const manager = app.make<QueueManager>('queue');
manager.registerDriver('redis', (config) => new RedisQueueDriver(config, myRedisClient));
```

### SQS Driver

The `sqs` driver stores jobs as Amazon SQS messages (it mirrors Laravel's
`Illuminate\Queue\SqsQueue`). Reservation uses SQS's own visibility timeout:
a popped message stays hidden from other consumers until it is deleted
(success) or `changeMessageVisibility` re-times it (release), so a crashed
worker's job simply becomes visible again - and its attempt count comes from
`ApproximateReceiveCount`, which increments once per delivery.

`@aws-sdk/client-sqs` is an optional peer dependency. Install it only when you
use an sqs connection:

```bash
npm install @aws-sdk/client-sqs
```

SQS's service limits are validated before a request is ever signed, and
provider-side rejections map onto the same actionable errors:

- `later()` delays over 15 minutes (the `DelaySeconds` cap) throw `SqsLimitExceededException`
- release delays over 12 hours (the visibility-timeout cap) throw the same
- payloads over 256 KiB (the message-size cap) throw the same
- delays/releases that outlive the queue's `retention_period` (14 days at most)
  throw the same, since the message would be discarded before it is delivered

Queue names resolve through `prefix` + name + `suffix` exactly like Laravel
(`https://sqs.<region>.amazonaws.com/<account>/<name>`), full queue URLs pass
through untouched, and a `.fifo` name keeps its extension last. FIFO queues
get deterministic `MessageGroupId`/`MessageDeduplicationId` values: jobs can
carry a `messageGroup` property/method and a `deduplicationId` (or
`deduplicator`) hook, `pushRaw` accepts `MessageGroupId`/`MessageDeduplicationId`
options, and the driver defaults to the queue name / a payload hash - so
identical payloads deduplicate within SQS's 5-minute window. Per-job delays
throw on FIFO queues, since AWS rejects the combination.

AWS failures surface as framework exceptions rather than raw SDK errors:
`QueueDoesNotExistException`, `QueueCredentialsException`,
`QueueThrottledException`, and `SqsQueueException` (base) - messages are
credential-redacted and never include job payloads.

```typescript
import { SqsQueue } from '@orchestr-sh/orchestr';

// Or register it explicitly with your own client (handy for tests):
const manager = app.make<QueueManager>('queue');
manager.registerDriver('sqs', (config) => new SqsQueue(config, myFakeOrRealSqsClient));
```

### Testing: Faking the Queue

`Queue.fake()` swaps the queue for a recorder so dispatches are asserted
instead of executed:

```typescript
import { QueueFacade as Queue } from '@orchestr-sh/orchestr';

const queue = Queue.fake();

await ProcessPodcast.dispatch(podcastId);

queue.assertPushed(ProcessPodcast);
queue.assertPushedOn('high', ProcessPodcast);
queue.assertNotPushed(SendAnalyticsReport);
queue.assertPushedWithChain(StartJob, ['OptimizeJob', 'ReleaseJob']);
queue.assertPushedWithBatch(ImportRow, batch.id);
queue.assertNothingPushed(); // throws - jobs were recorded
```

### Unique Jobs

A job implementing `ShouldBeUnique` acquires a cache lock at dispatch; while
the lock is held, additional dispatches with the same `uniqueId()` are
silently skipped. The worker releases the lock when the job finishes or
permanently fails (or after `uniqueFor` seconds elapse). Implement
`ShouldBeUniqueUntilProcessing` to release the lock as soon as the job is
popped (before it runs):

```typescript
import { Job, ShouldBeUnique } from '@orchestr-sh/orchestr';

export class UpdateSearchIndex extends Job implements ShouldBeUnique {
  public uniqueFor = 3600; // lock safety-net TTL (seconds)

  constructor(public productId: number) {
    super();
  }

  uniqueId(): string {
    return `search-index-${this.productId}`;
  }

  async handle(): Promise<void> {
    // ...
  }
}
```

Uniqueness requires the cache subsystem (`CacheServiceProvider`) and a
container-backed `QueueManager`.

### Dispatching After Commit

A job dispatched with `afterCommit()` (or on a connection with
`after_commit: true`) is not pushed until the outermost database transaction
commits, and is discarded if that transaction rolls back - so a queued job
never observes uncommitted data:

```typescript
await ProcessPodcast.dispatch(podcastId).afterCommit();
```

The transaction is resolved from the driver's own connection (the `database`
driver) or, failing that, the application's default `db` connection.

### Creating Jobs

Jobs are classes that extend the `Job` base class:

```typescript
import { Job } from '@orchestr-sh/orchestr';

export class ProcessPodcast extends Job {
  public tries = 5;
  public timeout = 120;
  public backoff = [10, 30, 60];

  constructor(public podcastId: number) {
    super();
  }

  async handle(): Promise<void> {
    // Process the podcast
    const podcast = await Podcast.find(this.podcastId);
    await podcast.process();
  }

  async failed(error: Error): Promise<void> {
    // Handle job failure
    console.error(`Failed to process podcast ${this.podcastId}:`, error);
  }
}

// Create via CLI
npx orchestr make:job ProcessPodcast
npx orchestr make:job SendEmail --sync  // Synchronous job
```

### Dispatching Jobs

```typescript
// Basic dispatch
await ProcessPodcast.dispatch(podcastId);

// Fluent dispatch API
await ProcessPodcast.dispatch(podcastId)
  .onQueue('high-priority')
  .onConnection('redis')
  .delay(60)
  .tries(3)
  .timeout(300)
  .backoff([30, 60, 120]);

// Conditional dispatch
await ProcessPodcast.dispatchIf(podcast.needsProcessing, podcastId);
await ProcessPodcast.dispatchUnless(podcast.isProcessed, podcastId);

// Synchronous dispatch (runs immediately)
await ProcessPodcast.dispatchSync(podcastId);

// Using the Queue facade
import { QueueFacade as Queue, Bus } from '@orchestr-sh/orchestr';

await Queue.push(new ProcessPodcast(podcastId));
await Queue.pushOn('high-priority', new ProcessPodcast(podcastId));
await Queue.later(60, new ProcessPodcast(podcastId));

await Bus.dispatch(new ProcessPodcast(podcastId));
await Bus.dispatchSync(new ProcessPodcast(podcastId));
```

### Routing Jobs by Class

Instead of repeating `onConnection()`/`onQueue()` at every call site, register a
default route for a job class once (Laravel 13's `Queue::route`):

```typescript
import { QueueFacade as Queue } from '@orchestr-sh/orchestr';

Queue.route(ProcessPodcast, { connection: 'redis', queue: 'podcasts' });

// Laravel-compatible positional form: route(class, queue, connection)
Queue.route(EncodePodcast, 'encodes', 'redis');

await ProcessPodcast.dispatch(podcastId); // → redis connection, "podcasts" queue
```

Routes apply uniformly to every dispatch that passes through the queue manager:
`dispatch`, `push`, `later`, `bulk`, chains, batches, queued listeners, queued
notifications, mailables, and broadcasts. Resolution walks the job's real class
inheritance chain, so a subclass is routed by its base class's rule and the
most specific registration wins (a route for `EncodePodcast` overrides one for
its parent). Registered deserialization names (`registerJob()`) are a separate
registry and never act as route targets.

Precedence: explicit per-call values always beat class routes, and class routes
beat connection defaults. `Queue.push(job, queue)` / `Queue.later(d, job,
queue)` arguments and pending-dispatch settings (`onQueue`, `onConnection`,
`pushOn`) override a rule without changing it, and the routing resolved at
dispatch time is kept for delayed and after-commit dispatches - it is
snapshotted into the job payload (`payload.route`) and unaffected by later
route edits.

```typescript
Queue.route(ProcessPodcast, { connection: 'redis', queue: 'podcasts' });

await ProcessPodcast.dispatch(1).onQueue('urgent'); // still on redis, queue "urgent"
// ... and the next plain dispatch still goes to "podcasts"
```

Routes live in one central registry: `Queue.forgetRoute(ProcessPodcast)` drops
a single rule and `Queue.flushRoutes()` clears all of them - call it in your
test teardown so registrations never leak between tests. The same registry is
honoured under `Queue.fake()`, so faked assertions see routed
connections/queues exactly like real drivers.

### Job Decorators

Retry and routing behavior can be colocated with the job class itself using
decorators - the TypeScript equivalents of Laravel 13's
`Illuminate\Queue\Attributes/*` classes:

```typescript
import {
  Backoff,
  Delay,
  DeleteWhenMissingModels,
  FailOnTimeout,
  Job,
  MaxExceptions,
  Queue,
  QueueConnection, // the @Connection decorator, aliased at the root (Database owns `Connection`)
  RetryFor,
  Timeout,
  Tries,
  UniqueFor,
  WithoutRelations,
} from '@orchestr-sh/orchestr';

@QueueConnection('redis')
@Queue('imports')
@Tries(3)
@Backoff([10, 30, 60])
@Timeout(300)
@RetryFor(3600)
@FailOnTimeout()
@MaxExceptions(2)
@UniqueFor(3600)
@DeleteWhenMissingModels()
@WithoutRelations()
class ImportJob extends Job {
  async handle(): Promise<void> {}
}

await ImportJob.dispatch(file); // no per-call configuration needed
```

| Decorator | Effect |
| --- | --- |
| `@Connection('redis')` | Default connection, like an instance `connection` property |
| `@Queue('imports')` | Default queue, like an instance `queue` property |
| `@Delay(60)` | Job waits before becoming available (seconds or a `Date`) |
| `@Tries(3)` | Attempt cap written to the payload as `maxTries` |
| `@Backoff(30)` / `@Backoff([10, 30, 60])` | Fixed or per-attempt retry delay; the last array entry repeats |
| `@Timeout(300)` | Per-run deadline; the worker aborts the job's signal past it |
| `@RetryFor(3600)` | Relative retry window, resolved to an absolute `retryUntil` at dispatch |
| `@FailOnTimeout()` / `@FailOnTimeout(false)` | Timeout is terminal vs. released for another attempt |
| `@MaxExceptions(2)` | Fail after N exception attempts (self-releases don't count) |
| `@UniqueFor(3600)` | Unique-lock TTL; makes the job unique even without `ShouldBeUnique` |
| `@DeleteWhenMissingModels()` | Models serialize as missing-aware references; the worker deletes jobs whose model was missing |
| `@WithoutRelations()` | Models serialize through their own serializer with loaded relations omitted |

One reader - `QueueAttributes` - resolves all of this; no other part of the
queue inspects decorator metadata. **Precedence** is per attribute:

```
explicit instance property / pending-dispatch fluent setting
  > decorator (inheritance chain, most specific class first)
    > Queue.route(...) class rule (routing only)
      > framework default
```

Decorators inherit down the class chain and a subclass can restate any single
one to override it (`class Child extends Parent` sees `@Tries` from `Parent`;
`@Tries(9)` on the child wins while the rest still inherits).

**Differences from PHP attributes:**

- `Job` initializes `tries = 1`, `timeout = 60`, and `failOnTimeout = false`
  as field defaults, so a value equal to that default cannot be distinguished
  from "never set" - the decorator wins over it. Assigning the default on an
  instance cannot override a decorator (in PHP an unassigned property simply
  does not shadow the attribute). Pending-dispatch fluent settings are always
  explicit: `.tries(1)` overrides `@Tries(3)`.
- `@Delay` and `@RetryFor` are Orchestr spellings of the `$delay` property and
  of a relative retry window (Laravel exposes `retryUntil`/`#[RetryUntil]`
  absolutes), because class metadata is written at definition time, not at
  dispatch.
- `@FailOnTimeout(false)` is the only way to opt out of failing on timeout:
  without a decorator the worker keeps its historic behavior of treating a
  timeout as terminal (Laravel defaults to retrying until tries run out).
- `@UniqueFor` without the `ShouldBeUnique` interface locks by job class name
  (Laravel's default unique id), since TypeScript interfaces are erased.
- Models serialize inline in this port (no restore-time re-hydration by key),
  so `@DeleteWhenMissingModels` marks a model missing when it had no primary
  key or `exists === false` at dispatch; the worker then deletes the job
  instead of running it, and the `{ _type: 'Model' }` reference is stripped
  again when the job is restored. With the decorator absent, such a reference
  fails the job with `MissingModelException`.
- Decorator metadata never reaches the payload: jobs serialize plain JSON -
  resolved values land in the same fields explicit properties would set, and
  nothing (functions, reflect keys) leaks into stored data.

`Queue.fake()` honours decorators too, so assertions like
`assertPushedOn('imports', ImportJob)` work without any driver.

### Command Bus

`Bus` is a first-class command dispatcher (bound as the `bus` service via
`BusServiceProvider`, independently from `queue`). Commands run synchronously
unless they are explicitly queueable — jobs extending `Job` or classes marked
`queued = true` — so a plain command never lands on the default queue:

```typescript
// Self-handled synchronous command: runs immediately
class UpdatePodcast {
  constructor(public podcastId: number) {}

  async handle(): Promise<string> {
    return `updated-${this.podcastId}`;
  }
}

const result = await Bus.dispatch(new UpdatePodcast(1));

// Mapped handlers keep commands and logic separate, with container injection
class ImportPodcast {
  constructor(public path: string) {}
}

class ImportPodcastHandler {
  constructor(private readonly storage: StorageManager) {} // injected

  async handle(command: ImportPodcast): Promise<void> {
    await this.storage.get(command.path);
  }
}

Bus.map([[ImportPodcast, ImportPodcastHandler]]);

// Other dispatch modes
await Bus.dispatchNow(new ImportPodcast('a.csv')); // always in-process
await Bus.dispatchToQueue(new ProcessPodcast(1)); // always via QueueManager
Bus.dispatchAfterResponse(new SendReceipt(1)); // runs after the response is sent
await Bus.dispatchAfterCommit(new AuditAction(1)); // discarded on rollback
```

Queueable commands ride the existing queue behaviour unchanged: connection,
queue and delay routing, unique locks, `afterCommit`, chains and batches.
Command middleware (distinct from per-job worker middleware) wraps dispatch:

```typescript
Bus.pipeThrough([
  (command, next) => {
    console.log('dispatching', command.constructor.name);
    return next(command); // skipping next() short-circuits the dispatch
  },
]);
```

### Faking the Command Bus

`Bus.fake()` swaps the command bus for a recorder: handlers never run and no
job reaches a queue driver, while every dispatch is recorded per channel -
queued (`dispatch()` of queueable commands, `dispatchToQueue()`, chain heads),
sync (`dispatchSync()`, `dispatchNow()`, in-process plain commands),
after-response and after-commit:

```typescript
import { Bus } from '@orchestr-sh/orchestr';

const bus = Bus.fake();

await Bus.dispatch(new ProcessPodcast(podcastId));
await Bus.dispatchSync(new UpdatePodcast(podcastId));
Bus.dispatchAfterResponse(new SendReceipt(orderId));
await Bus.dispatchAfterCommit(new AuditLog(entry));

bus.assertDispatched(ProcessPodcast); // any channel
bus.assertDispatchedToQueue(ProcessPodcast, (job) => job.podcastId === podcastId);
bus.assertDispatchedSync(UpdatePodcast);
bus.assertDispatchedAfterResponse(SendReceipt);
bus.assertDispatchedAfterCommit(AuditLog);
bus.assertDispatchedTimes(UpdatePodcast, 1);
bus.assertNotDispatched(DeletePodcast);
bus.assertNothingDispatched(); // throws - dispatches were recorded

// Chains and batches record membership/order without queue or database work
await Bus.chain([new StartJob(id), new OptimizeJob(id), new ReleaseJob(id)]).dispatch();
bus.assertChained([StartJob, OptimizeJob, ReleaseJob]);

await Bus.batch([new ImportRow(1), new ImportRow(2)]).name('imports').dispatch();
bus.assertBatched([ImportRow, ImportRow]); // or a (batch) => boolean predicate
bus.assertBatchedJob(ImportRow, 2);
bus.assertBatchCount(1);

// Selective faking, restore the real dispatcher, or clear the recordings
Bus.fake([ProcessPodcast]);          // only fakes the listed commands
Bus.fakeExcept([AuditLog]);          // fakes everything but the listed ones
Bus.restoreFake();                   // real dispatching again (or bus.restore())
Bus.fake().reset();                  // keep faking, discard the recordings
```

The assertions are also available on the facade after `Bus.fake()`
(`Bus.assertDispatched(...)` etc.), and `Bus.fakeFor(async (bus) => ...)`
scopes the fake to a callback. Faking the bus leaves the `queue` service -
including an active `Queue.fake()` - untouched.

### Job Middleware

Middleware can be applied to jobs for rate limiting, preventing overlaps, and throttling exceptions:

```typescript
import { RateLimited, WithoutOverlapping, ThrottlesExceptions } from '@orchestr-sh/orchestr';

export class ProcessPodcast extends Job {
  constructor(public podcastId: number) {
    super();
  }

  middleware() {
    return [
      // Allow 10 jobs per minute
      new RateLimited('podcasts', 10, 60).releaseAfter(30),

      // Prevent overlapping jobs for the same podcast
      new WithoutOverlapping(this.podcastId)
        .releaseAfter(10)
        .expireAfter(300),

      // Throttle on too many exceptions
      new ThrottlesExceptions(5, 10).backoff(5),
    ];
  }

  async handle(): Promise<void> {
    // Process podcast
  }
}
```

### Job Chaining

Execute jobs sequentially - if one fails, the chain stops:

```typescript
import { Bus } from '@orchestr-sh/orchestr';

await Bus.chain([
  new ProcessPodcast(podcastId),
  new OptimizePodcast(podcastId),
  new PublishPodcast(podcastId),
  new NotifySubscribers(podcastId),
])
  .onQueue('processing')
  .onConnection('redis')
  .delay(300)
  .catch((error) => {
    console.error('Chain failed:', error);
  })
  .dispatch();
```

### Job Batching

Execute jobs concurrently with progress tracking. Batches are **persistent**:
`dispatch()` stores a record in the configured `queue.batching` table *before*
any job is pushed, every job payload carries the batch id, and queue workers
update the same record as jobs succeed or fail permanently - so `Bus.findBatch`
works from any process (dispatch app, worker, console command):

```typescript
import { Bus } from '@orchestr-sh/orchestr';

const batch = await Bus.batch([
  new ImportRow(1),
  new ImportRow(2),
  new ImportRow(3),
  new ImportRow(4),
])
  .name('CSV Import')
  .then((batch) => {
    console.log('All imports complete!');
  })
  .catch((batch, error) => {
    console.error('A job failed:', error);
  })
  .finally((batch) => {
    console.log(`Processed ${batch.processedJobs}/${batch.totalJobs} jobs`);
  })
  .allowFailures()
  .onQueue('imports')
  .dispatch();

// Check batch progress
console.log(`Progress: ${batch.progress()}%`);
console.log(`Pending: ${batch.pendingJobs}`);
console.log(`Failed: ${batch.failedJobs}`);

// ...or re-read the stored state at any time
const fresh = await Bus.findBatch(batch.id);
```

Create the backing table with the migration stub, and schedule pruning of old
finished batches:

```bash
npx orchestr queue:batches-table   # creates the job_batches migration
npx orchestr queue:prune-batches --hours=24
```

**Worker semantics** (matching Laravel):

- Ordinary retry attempts never touch the pending count; only success and the
  final failure record a job, and repository updates are atomic, so concurrent
  workers cannot drive counts negative or fire completion callbacks twice.
- A failed job stays counted as pending until it succeeds (e.g. via
  `queue:retry`), so `pendingJobs - failedJobs === 0` means "every job ran".
- By default the first permanent failure **cancels** the batch (pending jobs
  check `batch().cancelled()` and bail); `.allowFailures()` keeps it running.
- `batch.add(jobs)` extends a live batch from anywhere; adding to a finished
  or cancelled batch throws.

**Callbacks across processes**: JavaScript closures are never serialized into
the batch row. Callbacks passed directly to `.then()/.catch()/.finally()` are
process-local (they fire in the dispatching application only). To have worker
processes run them, register them by name on every process that should fire
them and pass the name instead:

```typescript
// Registered at boot in the dispatcher AND every worker process
Bus.registerBatchCallback('imports:done', (batch) => notifyOwner(batch.id));

await Bus.batch(rows).then('imports:done').dispatch();
```

The batch classes live in `src/Bus` (`Batch`, `PendingBatch`,
`BatchRepository`, `DatabaseBatchRepository`); the historical
`src/Queue/Batching` import paths remain as compatibility re-exports.

### Running Workers

Process queued jobs with the worker daemon:

```bash
# Start a worker
npx orchestr queue:work

# Specify connection and queue
npx orchestr queue:work database --queue=high-priority,default

# Worker options
npx orchestr queue:work database \
  --queue=high,default \
  --tries=3 \
  --timeout=90 \
  --sleep=3 \
  --max-jobs=1000 \
  --max-time=3600 \
  --memory=128 \
  --rest=0

# Process a single job (--once)
npx orchestr queue:work --once

# Stop when queue is empty
npx orchestr queue:work --stop-when-empty

# Restart all workers gracefully
npx orchestr queue:restart

# Development loop: keep the worker running, restarting it automatically
npx orchestr queue:listen
npx orchestr queue:listen redis --queue=high,default

# Restart the worker when source files change (default: ./src)
npx orchestr queue:listen --watch=src,app
```

`queue:work` is the production daemon: it boots once and caches loaded code.
`queue:listen` is the development counterpart - it supervises short-lived
`queue:work` child processes and respawns them whenever the worker exits, a
`queue:restart` (SIGUSR2) signal arrives, or (with `--watch`) source files
change, so code edits always take effect without a manual restart.

### Failed Jobs

Manage failed jobs through the CLI or programmatically:

```bash
# List all failed jobs
npx orchestr queue:failed

# Retry a specific failed job
npx orchestr queue:retry 5

# Retry all failed jobs
npx orchestr queue:retry all

# Forget (delete) a failed job
npx orchestr queue:forget 5

# Flush all failed jobs
npx orchestr queue:flush

# Prune failed jobs older than 48 hours
npx orchestr queue:prune-failed --hours=48
```

### Queue Monitoring

```bash
# Monitor queue for jobs exceeding thresholds
npx orchestr queue:monitor database:default --max=100

# Clear all jobs from a queue
npx orchestr queue:clear database --queue=default
```

### Database Setup

```bash
# Create queue tables migration
npx orchestr queue:table

# Create failed jobs table migration
npx orchestr queue:failed-table

# Create job batches table migration
npx orchestr queue:batches-table

# Run migrations
npx orchestr migrate
```

### Job Events

Register callbacks for job lifecycle events:

```typescript
import { QueueFacade as Queue } from '@orchestr-sh/orchestr';

// Before job processing
Queue.before((connectionName, job) => {
  console.log(`Processing: ${job.displayName()}`);
});

// After job processing
Queue.after((connectionName, job) => {
  console.log(`Completed: ${job.displayName()}`);
});

// When a job fails
Queue.failing((connectionName, job, error) => {
  console.error(`Failed: ${job.displayName()}`, error);
});

// On each worker loop iteration
Queue.looping(() => {
  // Perform maintenance tasks
});
```

### Custom Queue Drivers

Extend the queue system with custom drivers. Built-in drivers include `sync`,
`database`, `null`, `redis`, and `sqs`; a custom driver implements the same
`QueueDriver` contract (and optionally `executesInline()` /
`getTransactionConnection()` to integrate with unique jobs and `after_commit`
dispatching):

```typescript
import { QueueDriver, QueueDriverJob, Job } from '@orchestr-sh/orchestr';

class RabbitMqDriver implements QueueDriver {
  async push(job: Job, queue?: string): Promise<string> {
    // Push job to RabbitMQ
    return jobId;
  }

  async pop(queue?: string): Promise<QueueDriverJob | null> {
    // Pop (and reserve) the next job from RabbitMQ
    return null;
  }

  // Implement size/later/bulk/release/delete/clear/getConnectionName/... as well

  getConnectionName(): string {
    return 'rabbitmq';
  }
  setConnectionName(name: string): void {}
  getQueue(queue?: string): string {
    return queue || 'default';
  }
  async size(): Promise<number> {
    return 0;
  }
  async pushRaw(payload: string, queue?: string): Promise<string> {
    return '';
  }
  async later(delay: number | Date, job: Job, queue?: string): Promise<string> {
    return this.push(job, queue);
  }
  async bulk(jobs: Job[], queue?: string): Promise<void> {}
  async release(id: string, delay?: number): Promise<void> {}
  async delete(id: string): Promise<void> {}
  async clear(queue?: string): Promise<number> {
    return 0;
  }
}

// Register the driver
const manager = app.make<QueueManager>('queue');
manager.registerDriver('rabbitmq', (config) => new RabbitMqDriver(config));
```

### Job Timeouts & Cancellation

Every job runs under a timeout (`job.timeout`, falling back to the worker's
`--timeout`). On expiry the worker aborts the job's `AbortSignal` and marks
the job failed:

```typescript
export class GenerateReport extends Job {
  public timeout = 30;

  async handle(signal?: AbortSignal): Promise<void> {
    // Cooperative: stop early when the worker asks for cancellation
    for (const chunk of this.chunks) {
      if (signal?.aborted || this.cancelled) return;
      await process(chunk);
    }
  }
}
```

The signal is passed to `handle()` and is also available as `job.signal` /
`job.cancelled`. JavaScript promises cannot be cancelled in-process, so a
non-cooperative `handle()` keeps running after the timeout; the worker still
marks the job failed and moves on. Deploy long-running or untrusted jobs on an
isolated runner (worker thread / child process) if their work must be killed
outright.


## Cache System

Orchestr provides a flexible caching system with multiple drivers, tags, locks, and stale-while-revalidate support.

### Configuration

Configure cache stores in your application:

```typescript
import { CacheServiceProvider } from '@orchestr-sh/orchestr';

app.register(new CacheServiceProvider(app));

// Configure in ConfigServiceProvider
{
  cache: {
    default: 'file',
    prefix: 'app_cache_',
    stores: {
      array: {
        driver: 'array',
        serialize: false,
      },
      file: {
        driver: 'file',
        path: 'storage/framework/cache/data',
      },
      database: {
        driver: 'database',
        connection: null,
        table: 'cache',
      },
      redis: {
        driver: 'redis',
        connection: 'default', // Redis connection name when the shared redis service is registered
        host: '127.0.0.1',
        port: 6379,
        password: undefined,
        db: 0,
      },
      memcached: {
        driver: 'memcached',
        servers: ['127.0.0.1:11211'], // one or many 'host:port' locations
        persistentId: '', // share one client across stores with the same id
        username: undefined, // optional SASL credentials
        password: undefined,
      },
      dynamodb: {
        driver: 'dynamodb',
        table: 'cache',
        region: 'us-east-1',
        key: undefined, // optional static AWS credentials
        secret: undefined,
        endpoint: undefined, // DynamoDB Local / LocalStack
        keyAttribute: 'key',
        valueAttribute: 'value',
        expirationAttribute: 'expires_at',
      },
      null: {
        driver: 'null',
      },
    },
    remember: {
      lock: false, // stampede protection for remember()
      lock_seconds: 30,
    },
  },
}
```

### Basic Usage

```typescript
import { Cache } from '@orchestr-sh/orchestr';

// Store items
await Cache.put('key', 'value', 3600); // TTL in seconds
await Cache.put('key', 'value', new Date('2024-12-31')); // TTL as Date
await Cache.forever('key', 'value'); // Store forever

// Retrieve items
const value = await Cache.get('key');
const value = await Cache.get('key', 'default value');
const value = await Cache.get('key', () => 'computed default');

// Multiple items
await Cache.putMany({ key1: 'value1', key2: 'value2' }, 3600);
const values = await Cache.many(['key1', 'key2']);

// Check existence
if (await Cache.has('key')) {
  // Key exists
}

if (await Cache.missing('key')) {
  // Key does not exist
}

// Remove items
await Cache.forget('key');
await Cache.flush(); // Clear all cache

// Retrieve and delete
const value = await Cache.pull('key', 'default');
```

### Remember Pattern

Cache the result of expensive operations:

```typescript
// Cache for 1 hour if not exists
const user = await Cache.remember('user:1', 3600, async () => {
  return await User.find(1);
});

// Cache forever if not exists
const settings = await Cache.rememberForever('settings', async () => {
  return await fetchSettings();
});

// Add only if key doesn't exist
await Cache.add('key', 'value', 3600);
```

### Flexible Caching (Stale-While-Revalidate)

Serve stale content while revalidating in the background:

```typescript
// Fresh for 30s, stale for up to 300s
const data = await Cache.flexible('api:data', [30, 300], async () => {
  return await fetchFromAPI();
});

// First 30 seconds: serves fresh data
// After 30 seconds: serves stale data, triggers background refresh
// After 300 seconds: fetches fresh data synchronously
```

### Incrementing and Decrementing

```typescript
// Increment
await Cache.increment('views'); // +1
await Cache.increment('views', 5); // +5

// Decrement
await Cache.decrement('views'); // -1
await Cache.decrement('views', 3); // -3
```

### Multiple Stores

Switch between different cache stores:

```typescript
// Use specific store
await Cache.store('redis').put('key', 'value', 3600);
await Cache.store('file').put('key', 'value', 3600);
await Cache.store('database').put('key', 'value', 3600);

// Chain operations
const value = await Cache.store('redis').remember('expensive', 3600, async () => {
  return await computeExpensiveValue();
});
```

### Cache Tags

Group related cache entries for easy invalidation:

```typescript
// Store tagged items
await Cache.tags(['people', 'artists']).put('John', johnData, 3600);
await Cache.tags(['people', 'authors']).put('Anne', anneData, 3600);
await Cache.tags('products').put('product:1', productData, 3600);

// Retrieve tagged items
const john = await Cache.tags(['people', 'artists']).get('John');

// Flush by tag (removes all tagged entries)
await Cache.tags('people').flush(); // Removes John and Anne
await Cache.tags(['people', 'artists']).flush();

// Remember with tags
const user = await Cache.tags(['users', 'premium']).remember('user:1', 3600, async () => {
  return await User.find(1);
});
```

### Cache Locks

Atomic locks for preventing race conditions:

```typescript
// Basic lock usage
const lock = Cache.lock('processing', 120);

if (await lock.get()) {
  try {
    // Critical section
    await processExpensiveOperation();
  } finally {
    await lock.release();
  }
}

// Auto-release with callback
await Cache.lock('processing', 120).get(async () => {
  // Lock is automatically released after callback
  await processExpensiveOperation();
});

// Block until lock is acquired
try {
  await Cache.lock('processing', 120).block(10, async () => {
    // Wait up to 10 seconds for lock
    await processExpensiveOperation();
  });
} catch (error) {
  // LockTimeoutException after 10 seconds
}

// Check lock ownership
const lock = Cache.lock('processing', 120);
await lock.get();

if (await lock.isOwnedByCurrentProcess()) {
  await lock.release();
}

// Force release (ignores ownership)
await lock.forceRelease();
```

### Database Setup

```bash
# Create cache table migration
npx orchestr cache:table

# Create the sessions table migration (for session.driver = 'database')
npx orchestr session:table

# Run migration
npx orchestr migrate
```

### Cache Commands

```bash
# Clear all cache
npx orchestr cache:clear

# Clear specific store (the store name is a positional argument)
npx orchestr cache:clear redis

# Forget a specific key
npx orchestr cache:forget key-name

# Forget from specific store
npx orchestr cache:forget key-name redis
```

### Redis Store

The `redis` driver is built in and backed by the optional `ioredis` peer
dependency (install it only when a redis connection is used):

```bash
npm install ioredis
```

With the shared [Redis](#redis-connections) service registered, the store runs
on the `redis` manager and `connection` picks the named Redis connection
(Laravel's `cache.stores.redis.connection`); otherwise it self-connects from
the store's host/port/password/db config, and an injected `client` always
wins. Either way the store never closes a connection it does not own.

```typescript
// config: cache.stores.redis = { driver: 'redis', connection: 'cache', host, port, password, db }
await Cache.store('redis').put('key', 'value', 3600);

// Cache.lock() runs as atomic Redis Lua scripts on this store, so two
// processes can never hold the same lock and only the owner can release it.
await Cache.store('redis').lock('processing', 120).get(async () => {
  await processExpensiveOperation();
});

// Extend a key's TTL without touching its value, or change the prefix live.
await Cache.touch('key', 3600);
Cache.setPrefix('app_');
```

### Memcached Store

The `memcached` driver is built in and backed by the optional `memjs` peer
dependency (install it only when a memcached connection is used):

```bash
npm install memjs
```

Servers, SASL credentials and a persistent connection id come from the store
config (mirroring Laravel's `cache.stores.memcached` plus the PECL
persistent-id/authentication options):

```typescript
// config: cache.stores.memcached = {
//   driver: 'memcached',
//   servers: ['127.0.0.1:11211', 'cache2:11211'], // one or many
//   persistentId: 'cache',                        // shared client per id
//   username: process.env.MEMCACHED_USERNAME,     // optional SASL
//   password: process.env.MEMCACHED_PASSWORD,
// }
await Cache.store('memcached').put('key', 'value', 3600);
```

TTLs are normalized the way the memcached protocol requires (positive values
travel as absolute UNIX timestamps, `forever()` uses the protocol's 0),
counters ride the server's native INCR/DECR, and keys memcached cannot store
verbatim (whitespace, control bytes, over 250) are replaced by a SHA-256
digest. `Cache.lock()` uses memcached's atomic ADD for acquisition and an
owner-checked DELETE for release, matching Laravel's `MemcachedLock`.

Client errors surface as `CacheConnectionException` (never as silent misses),
and an absent `memjs` install produces one actionable install message. A
different client library (or a fake for tests) can always be injected through
the store's `client` / `clientFactory` options.

### DynamoDB Store

The `dynamodb` driver is built in and backed by the optional AWS SDK v3
package (install it only when a DynamoDB connection is used):

```bash
npm install @aws-sdk/client-dynamodb
```

```typescript
// config: cache.stores.dynamodb = {
//   driver: 'dynamodb',
//   table: process.env.DYNAMODB_CACHE_TABLE ?? 'cache',
//   region: 'us-east-1',
//   key: process.env.AWS_ACCESS_KEY_ID,     // optional static credentials
//   secret: process.env.AWS_SECRET_ACCESS_KEY,
//   endpoint: undefined,                    // DynamoDB Local / LocalStack
//   keyAttribute: 'key',                    // attribute naming is configurable
//   valueAttribute: 'value',
//   expirationAttribute: 'expires_at',
//   maxItemSizeBytes: 400 * 1024,           // item-size guard
// }
await Cache.store('dynamodb').put('key', 'value', 3600);
```

Items use Laravel's attribute layout with a numeric `expires_at` TTL that
every read and condition check evaluates, numbers are stored as `N`
attributes so `increment()`/`decrement()` run as optimistic conditional
updates (seeded via conditional puts, retried inside a configurable window),
`many()` batches respect the 100-key service limit, and `Cache.lock()` rides
the store's conditional put plus owner-checked TTL refresh - the same
atomicity Laravel's `DynamoDbLock` documents. Unlike Laravel, `flush()` is
supported here (scan + batched deletes scoped to the store's key prefix, so
shared tables keep other applications' entries).

Clients stay injectable for tests through the store's `client` /
`clientFactory` options; provider failures surface as
`CacheConnectionException` and a missing SDK install produces one actionable
install message.

### Stampede-Protected Remember

`remember()`/`rememberForever()` can optionally compute behind a cache lock
(the cache is re-checked after acquiring, the lock is always released, and
concurrent callers execute the callback only once):

```typescript
// config/cache.ts
export default {
  // ...
  remember: {
    lock: true, // enable stampede protection
    lock_seconds: 30, // lock TTL while computing
  },
};
```

### Cache Events

Repositories broadcast Laravel-compatible cache events through the event
dispatcher once the `CacheServiceProvider` wires the `events` service in:
`CacheHit`, `CacheMissed`, `KeyWritten` (put/forever/increment/decrement),
`KeyForgotten`, and `CacheFlushed` - each carrying the store name, key,
value, TTL, and tag names where applicable.

```typescript
import { Event } from '@orchestr-sh/orchestr/Facades';
import { KeyWritten } from '@orchestr-sh/orchestr';

Event.listen(KeyWritten, (event: KeyWritten) => {
  console.log(`[cache:${event.storeName}] wrote ${event.key}`);
});
```

### Custom Cache Drivers

Array, file, database, redis, memcached, dynamodb and null ship as built-in
drivers. Anything else registers through `Cache.extend` (Laravel's
`Cache::extend`) with the same `Store` contract:

```typescript
import type { CacheStore } from '@orchestr-sh/orchestr';

class AuditLogStore implements CacheStore {
  async get(key: string): Promise<any> {
    // Get from the custom backend
  }

  async put(key: string, value: any, seconds: number): Promise<boolean> {
    // Put to the custom backend
  }

  // Implement other methods...
}

// Register the driver
const manager = app.make<CacheManager>('cache');
manager.extend('audit-log', (config) => new AuditLogStore(config));

await Cache.store('audit-log').put('key', 'value', 3600);
```

### Repository Methods

The cache repository provides these methods:

```typescript
// Basic operations
await Cache.get(key, defaultValue?)
await Cache.many(keys)
await Cache.put(key, value, ttl?)
await Cache.putMany(values, ttl?)
await Cache.forever(key, value)
await Cache.forget(key)
await Cache.flush()

// High-level operations
await Cache.has(key)
await Cache.missing(key)
await Cache.pull(key, defaultValue?)
await Cache.add(key, value, ttl?)
await Cache.remember(key, ttl, callback)
await Cache.rememberForever(key, callback)
await Cache.flexible(key, [freshTtl, staleTtl], callback)

// Numeric operations
await Cache.increment(key, value?)
await Cache.decrement(key, value?)

// Extend a TTL without changing the value
await Cache.touch(key, seconds?)

// Tags and locks
Cache.tags(names)
Cache.lock(name, seconds?, owner?)
Cache.restoreLock(name, owner)

// Store operations
Cache.store(name?)
Cache.getPrefix()
Cache.setPrefix(prefix)
```

## Redis Connections

Orchestr ships the shared Redis service Laravel apps know from
`Illuminate\Redis`: one `redis` manager resolves lazily-created, named
connections that every Redis-backed feature - the cache store, the queue
driver, the session store, and your own code - can reuse, instead of each
subsystem owning its own client.

### Setup

```typescript
import { RedisServiceProvider } from '@orchestr-sh/orchestr';

app.register(RedisServiceProvider);

// Configuration lives under database.redis, Laravel-style:
{
  database: {
    redis: {
      default: 'default',
      client: 'ioredis',
      options: {
        prefix: 'app_',            // key prefix for connections without their own
      },
      connections: {
        default: { url: undefined, host: '127.0.0.1', port: 6379, username: undefined, password: undefined, database: 0 },
        cache: { host: '127.0.0.1', database: 1 },
        sessions: { host: '127.0.0.1', prefix: 'sess:' },
        shards: { cluster: true, nodes: ['127.0.0.1:7000', '127.0.0.1:7001'] },
      },
    },
  },
}
```

`ioredis` is an optional peer dependency: it is only imported when a real
connection runs its first command, and the failure message tells you to
`npm install ioredis` (or supply a client) when it is missing. Without any
configuration the provider falls back to `REDIS_URL`, `REDIS_HOST`,
`REDIS_PORT`, `REDIS_USERNAME`, `REDIS_PASSWORD`, `REDIS_DB`, and
`REDIS_CACHE_DB`.

### Usage

```typescript
import { Redis } from '@orchestr-sh/orchestr/Facades';

// Commands run on the default connection...
await Redis.set('key', 'value');
await Redis.get('key');

// ...or on a named one. Connections resolve lazily and are cached.
const cache = Redis.connection('cache');
await cache.setnx('lock:order-1', 'owner');
await cache.expire('lock:order-1', 30);

// Any command the client library supports flows through the connection
// proxy - the manager never reimplements Redis commands.
await cache.zadd('scores', 10, 'ada');
await cache.hgetall('user:1');

// Pipelines and transactions (results are the client's exec replies)
const results = await Redis.pipeline(async (pipeline) => {
  pipeline.get('a');
  pipeline.set('b', '1');
});
await Redis.transaction(async (multi) => {
  multi.incrby('counter', 1);
});

// Lua
await Redis.eval('return KEYS[1]', 1, 'mykey');

// Pub/sub on dedicated subscriber clients
await Redis.subscribe('orders.created', (channel, message) => console.log(message));
await Redis.psubscribe('news.*', (pattern, channel, message) => render(channel, message));
await Redis.publish('orders.created', JSON.stringify({ id: 1 }));
await Redis.unsubscribe('orders.created');
await Redis.closeSubscribers();

// Lifecycle
Redis.purge('cache');              // forget the resolved connection
await Redis.disconnect('cache');   // close it, too - other names stay live
Redis.connections();               // resolved connection instances
```

### Command events

Every command proxied through a connection dispatches a `CommandExecuted`
event carrying the command, its parameters, the connection, and the duration
in milliseconds; failures dispatch `CommandFailed` before rethrowing.
Parameters are bounded: at most five arguments, keys visible, payload values
masked as `[payload]`, configured credentials replaced with `[redacted]`, and
Lua scripts summarized by length - so events are safe to log. Set
`database.redis.events.payload_values` to include payload strings.

```typescript
Event.listen(CommandExecuted, (event) => {
  log(`${event.connectionName}.${event.command} took ${event.time}ms`);
});
```

Lost-connection errors are classified consistently for cache/queue/session
callers via `causedByLostConnection(error)` and `isRetryableRedisCommand(command)`,
and idempotent commands are transparently replayed once against a rebuilt client.

### Custom drivers and client factories

`RedisManager.extend(driver, creator)` registers custom connection drivers
(selected with a connection's `client` setting), and the manager constructor
accepts `clientFactory` / `clusterFactory` hooks to build clients without
ioredis - the seam tests use to swap in fakes. Cache and queue drivers still
accept a directly injected client, and a connection config can carry a
pre-built one via `client`.

```typescript
const manager = app.make<RedisManager>('redis');
manager.extend('memory', (config, name) => myCustomConnection(config, name));
```

## Task Scheduling

Orchestr ships a Laravel-shaped task scheduler: define recurring closures, console commands, queued jobs, and shell commands once, then fire everything from a single crontab line.

```typescript
* * * * * orchestr schedule:run
```

### Configuration

Register the scheduler (or just resolve `schedule` - the `schedule:*` commands create one on demand):

```typescript
import { ScheduleServiceProvider, Schedule } from '@orchestr-sh/orchestr';

app.register(new ScheduleServiceProvider(app));

const schedule = app.make<Schedule>('schedule');
```

### Defining Schedules

Each registration method returns a fluent `Event`:

```typescript
// Closures
schedule
  .call(() => refreshStatistics(), 'refresh statistics')
  .everyFiveMinutes();

// Console commands (run through the container-bound ConsoleKernel)
schedule.command('report:send', { daily: true }).dailyAt('09:00');

// Queued jobs (instance, or class + constructor args)
schedule.job(new PruneOldRecords()).weeklyOn(0, '02:00');
schedule.job(ProcessUploads, [uploadId]).everyTenMinutes();

// Shell commands
schedule.exec('php pattern_check.php').hourlyAt(30);

// Grouped definitions
schedule.group((group) => {
  group.command('cache:prune').hourly();
  group.command('logs:archive').daily();
});
```

Available frequency helpers: `cron`, `everyMinute`, `everyFiveMinutes`, `everyTenMinutes`, `everyFifteenMinutes`, `everyThirtyMinutes`, `hourly`, `hourlyAt`, `daily`, `dailyAt`, `twiceDaily`, `weekly`, `weeklyOn`, `monthly`, `monthlyOn`, `quarterly`, `yearly`, `weekdays`, `weekends`, `days`, `mondays()`..`sundays`, plus `timezone`, `between`, and `unlessBetween`.

Cron expressions support the five standard fields with `*`, lists (`0,15`), ranges (`1-5`), steps (`*/5`, `1-10/2`, `5/15`), month names (`JAN`-`DEC`), weekday names (`SUN`-`SAT`), Sunday as `0` or `7`, and POSIX day-of-month / day-of-week semantics.

### Task Modifiers

```typescript
schedule
  .command('imports:run')
  .everyFifteenMinutes()
  .withoutOverlapping() // cache lock held for the duration of the run
  .onOneServer() // cache lock keeps other servers from claiming the run
  .runInBackground() // shell tasks detach; closures keep running without blocking
  .evenInMaintenanceMode() // still runs while storage/framework/down exists
  .when((now) => isTradingDay(now)) // conditional execution
  .skip(() => featureDisabled)
  .before((event) => log(`starting ${event.getDescription()}`))
  .onSuccess((event) => notify(`${event.getDescription()} done`))
  .onFailure((error, event) => alert(event.getDescription(), error))
  .after(() => cleanup());
```

`withoutOverlapping()` and `onOneServer()` both take their mutual exclusion from cache locks (the `cache` container binding), so they work across processes and across machines sharing a cache store.

### The `Schedule` Facade

```typescript
import { ScheduleFacade as Schedule } from '@orchestr-sh/orchestr';

Schedule.command('queue:restart').hourly();
const due = Schedule.dueEvents();
```

### Console Commands

| Command | Description |
| ------- | ----------- |
| `schedule:run` | Run all due tasks once (the crontab entry) |
| `schedule:work` | Long-running loop that runs due tasks every minute |
| `schedule:list` | List registered tasks with expressions and next run times (`--timezone=...`) |
| `schedule:test <task>` | Run a specific task immediately, regardless of schedule |

### Programmatic Execution

```typescript
const due = schedule.dueEvents(new Date());
const results = await schedule.run(new Date());

for (const { event, outcome } of results) {
  if (outcome.status === 'failure') console.error(event.getDescription(), outcome.error);
}
```

## View System

Orchestr includes a view system for rendering HTML templates, mirroring Laravel's Blade. Views are stored in `resources/views/` and use dot-notation for resolution (e.g., `'layouts.app'` resolves to `resources/views/layouts/app.html`).

### Configuration

```typescript
import { ViewServiceProvider } from '@orchestr-sh/orchestr';

app.register(new ViewServiceProvider(app));

// Configure in ConfigServiceProvider
{
  view: {
    paths: ['resources/views'],
    extensions: ['.html', '.orchestr.html'],
  },
}
```

### Basic Usage

Return views directly from route handlers using the `view()` helper:

```typescript
import { Route, view } from '@orchestr-sh/orchestr';

Route.get('/', () => {
  return view('welcome', { name: 'World' });
});
```

### View Facade

```typescript
import { ViewFacade as View } from '@orchestr-sh/orchestr';

// Create a view instance
const v = View.make('welcome', { name: 'World' });
const html = await v.render();

// Check if a view exists
if (View.exists('emails.invoice')) {
  // ...
}

// Share data with all views
View.share('appName', 'My App');
```

### Chaining Data

```typescript
const v = view('welcome')
  .with('name', 'John')
  .with({ role: 'admin', active: true });
```

### Template Syntax

**Output:**

```html
{{ variable }}              <!-- HTML-escaped (XSS-safe) -->
{!! variable !!}            <!-- Raw/unescaped output -->
```

**Conditionals:**

```html
@if(user.isAdmin)
  <p>Welcome, admin!</p>
@elseif(user.isMember)
  <p>Welcome, member!</p>
@else
  <p>Welcome, guest!</p>
@endif
```

**Loops:**

```html
@foreach(users as user)
  <li>{{ user.name }}</li>
@endforeach
```

**Includes:**

```html
@include('partials.nav')
@include('partials.alert', { type: 'success' })
```

### Layouts

Define a layout file (`resources/views/layouts/app.html`):

```html
<!DOCTYPE html>
<html>
<head>
  <title>@yield('title', 'My App')</title>
</head>
<body>
  @yield('content')
</body>
</html>
```

Extend it from a child template (`resources/views/welcome.html`):

```html
@extends('layouts.app')

@section('title')Welcome@endsection

@section('content')
  <h1>Hello, {{ name }}!</h1>
@endsection
```

### More Directives

Beyond the control-flow basics, the compiler covers Laravel's everyday directive surface:

```html
@unless(user.isAdmin) ... @else ... @endunless
@isset(a, b) ... @endisset          @empty(items) ... @endempty
@auth('web') ... @else ... @endauth  @guest ... @endguest
@can('update', post) ... @elsecan('view') ... @else ... @endcan
@cannot('delete', post) ... @endcannot   @canany(['view', 'publish']) ... @endcanany
@env('local', 'staging') ... @endenv     @production ... @endproduction
@session('status') {{ $value }} @endsession   @context('request.id') ... @endcontext
@hasSection('nav') ... @endif          @sectionMissing('foot') ... @endif
@pushOnce('scripts', 'chart') ... @endpushOnce  @prepend('head') ... @endprepend
@includeIf('partials.optional')  @includeWhen(show, 'partials.box')
@includeUnless(admin, 'partials.guest')  @includeFirst(['admin.alert', 'alert'])
@error('email', 'login') <p>{{ $message }}</p> @enderror
@fragment('cart-lines') <ul>...</ul> @endfragment
@verbatim  client-side {{ braces }} survive  @endverbatim
@php(total = items.length)  @php ... @endphp
@use('App.Ensembles.Post')   @use('App.Support.Str', 'Text')
@aware(['type', 'tone' => 'warm'])
@json(data)  @js(clientConfig)  @class(['btn', 'btn-lg' => large])  @style({ color: accent })
@checked(on) @selected(on) @disabled(off) @readonly(on) @required(on)
@lang('messages.hello')  @choice('apples', count)  @csrf  @method('PUT')
```

`\@directive`, `@@directive`, and `@{{ }}` escape exactly as in Blade, and
unterminated blocks fail compilation with the offending line number.

### Components

Blade-style `<x-...>` components are supported end to end:

```html
<x-alert type="error" :count="items.length" class="mb-4">
  Boom
  <x-slot name="footer">
    <button>Dismiss</button>
  </x-slot>
</x-alert>

<x-dynamic-component :component="which" />
```

- **Anonymous components** live in `resources/views/components/` (dot names
  map to directories: `<x-ui.button>` → `components/ui/button.html`, with
  `index.html` fallbacks). Inside the view, `@props(['type' => 'info'])`
  declares props with defaults; everything else lands in `$attributes`.
- **Class components** extend `Component`, bind matching attributes to
  constructor parameters through the service container, expose public fields
  and methods to the view via `data()`, and may opt out with
  `shouldRender()`:

  ```typescript
  import { Component } from '@orchestr-sh/orchestr';

  class Alert extends Component {
    type: string;
    constructor(type: string = 'info') {
      super();
      this.type = type;
    }
    render() {
      return 'components.alert'; // view name, inline Blade source, or HtmlString
    }
  }

  View.component('alert', Alert); // resources/views/components/alert.html
  ```

- **Registration helpers**: `View.component(alias, target)` (class, view name,
  or inline markup string), `View.components({...})`,
  `View.componentNamespace('shop', '/path/components')` and
  `View.anonymousComponentPath(dir)` for package components
  (`<x-shop::banner>`), plus `View.addNamespace('pkg', dir)` for
  `pkg::view` names in both views and components.
- **Attribute handling**: bare names render as `attr="attr"`, `:prop="expr"`
  binds an evaluated value, `@event="handler"` and `::literal="1"` pass
  through, `{{ $attributes }}` spreads the parent bag, and `key` is reserved.
- **The attributes bag**: `{{ $attributes->merge({ class: 'rounded' }) }}`
  combines classes defaults-first, with `class()`, `style()`, `only()`,
  `except()`, `get()`, and `has()` available on `ComponentAttributeBag`.
- **Slots**: the tag body renders as `$slot`, `<x-slot name="footer">` (or
  the `<x-slot:footer>` shorthand) fills named slots; slots always render in
  the parent scope, so component data and attributes never leak into them.
- **`@aware(['type'])`** reads variables from the enclosing component stack.

Compiled view caches track the component and include files each template
references (plus the directive/component registration state), so editing a
shared component file transparently recompiles every view that uses it.
Rendering single fragments is available through `await view.fragment('name')`.

### Response Integration

```typescript
// From a route handler
Route.get('/', (req, res) => {
  return res.view('welcome', { name: 'World' });
});
```

### View Commands

```bash
# Create a new view template
npx orchestr make:view welcome
npx orchestr make:view emails.invoice    # Creates resources/views/emails/invoice.html
```

## Deploying

Orchestr ships zero-dependency deploy tooling around **Symphony**, Orchestr's hosted control plane (`https://symphony.orchestr.sh`) that records projects, servers and deployment history. The actual deployment runs client-side: `orchestr deploy` builds with `npm run build`, tars `dist/` plus manifests, uploads over `scp`, and on the server installs production dependencies, links `shared/.env` and `shared/storage`, swaps the `releases/<timestamp>` → `current` symlink and reloads PM2. `ssh`/`scp` and `pm2` are the only external requirements.

```bash
# One-time: authenticate (email + password; the token is stored in ~/.orchestr/credentials, mode 0600)
npx orchestr deploy:login --email=you@example.com

# Register this project - writes symphony.json ({ "project": "my-app", "api": "..." }) to the repo root
npx orchestr deploy:init --name=my-app --repository=https://github.com/acme/my-app

# Optionally have orchestr set up a fresh Ubuntu box (Node 22, PM2, Nginx, Let's Encrypt, UFW,
# the `orchestr` user and the releases/shared directory layout) over direct root SSH
npx orchestr deploy:provision --host=203.0.113.10 --domain=app.example.com --email=you@example.com

# Register a server (or `deploy:server list` / `deploy:server remove --name=production`)
npx orchestr deploy:server add --host=203.0.113.10 --name=production --user=orchestr --deploy-path=/home/orchestr

# Manage environment variables (stored server-side, linked into each release as shared/.env)
npx orchestr deploy:env list
npx orchestr deploy:env set --key=APP_KEY --value=base64:...
npx orchestr deploy:env push --file=.env.production

# Ship it
npx orchestr deploy                       # build, upload, install, symlink swap, pm2 reload
npx orchestr deploy --migrate             # also runs `npx orchestr migrate` before activation
npx orchestr deploy --server=production   # limit to one server
npx orchestr deploy --no-build            # reuse the existing dist/
npx orchestr deploy:status --limit=5      # recent deployment records (uuid, status, commit, message)
npx orchestr deploy:rollback              # point the project back to the previous active release
```

`deploy:rollback` updates the Symphony record and hands you the release UUID; if PM2 is still running the old release it tells you to re-point the symlink (or just redeploy). Builds are tarballs of `dist/` plus any of `package.json`, lockfiles, `tsconfig.json` and `ecosystem.config.js/.cjs` found in the project root, so adjust `npm run build` to your bundler.

## Features

- ✅ Service Container & Dependency Injection
- ✅ Configuration System (inline + `config/` files + `.env` loading + `config:cache` snapshots)
- ✅ HTTP Router & Middleware
- ✅ Exception Handling (abort, HttpExceptions, JSON/HTML rendering)
- ✅ Sessions & CSRF Protection (array/file/cookie/database stores, flash data, token verification)
- ✅ Cookie Jar (queued cookies, `Cookie` value object, response middleware)
- ✅ Encrypted Cookies (`EncryptCookies` boundary, name-authenticated values, key rotation, exclusions)
- ✅ Controllers with DI
- ✅ FormRequest Validation
- ✅ Query Builder
- ✅ Ensemble ORM (ActiveRecord)
- ✅ Relationships (Standard + Polymorphic)
- ✅ Eager/Lazy Loading
- ✅ Relationship Existence Queries (`has`, `whereHas`, `whereRelation`, `whereBelongsTo`)
- ✅ Relationship Aggregates (`withCount`, `withSum`, `withExists`, `loadCount`, ...)
- ✅ One-of-Many Relations (`latestOfMany`, `oldestOfMany`, `ofMany`, `one()`, `limit()`), Default Models (`withDefault`) and Chaperoned Inverses (`chaperone`, `chaperoneWithDefault`)
- ✅ Pagination (length-aware, simple, and cursor/keyset)
- ✅ API Resources (`JsonResource`, `ResourceCollection`, response wrapping & conditional attributes) and JSON:API (`JsonApiResource`, includes, sparse fieldsets, pagination members)
- ✅ Migrations with Schema Builder
- ✅ Database Seeders
- ✅ Model Factories (states, sequences, `has`/`for`, Faker adapter)
- ✅ Events & Listeners
- ✅ Event Subscribers
- ✅ Model Lifecycle Events
- ✅ Event Testing (Fakes & Assertions)
- ✅ Queue System (Jobs, Chains, Batches, Workers, Redis & SQS drivers, Unique jobs, Testing fakes)
- ✅ Shared Redis Manager (named connections, pipelines/transactions/Lua/pub-sub, CommandExecuted events, lost-connection retries)
- ✅ Log Context (`Context` facade / `context()` helper - async-scoped repository with Laravel's normal + hidden bag operations, one log processor merging context into every record, `scope()` restoration across return/throw/reject, per-request context in the HTTP kernel, and queued-job context hydration + flush)
- ✅ Cache System (Tags, Locks, Flexible Caching, Redis store, Cache events)
- ✅ Task Scheduling (cron parser, closures/commands/jobs/shell, overlap & one-server cache locks)
- ✅ View System (Templates, Layouts, Directives, Blade Components - class/anonymous/inline/dynamic/namespaced tags with slots, attribute bags, `@props`/`@aware`, fragment rendering and dependency-tracked view caching)
- ✅ Soft Deletes
- ✅ Attribute Casting
- ✅ Password Hashing (scrypt default, bcrypt/argon2 optional, needsRehash)
- ✅ Encryption (AES-256-GCM payloads, encrypted casts) & Signed URLs
- ✅ Authentication (session + token guards, remember me, Ensemble user provider, auth/guest middleware)
- ✅ Password Resets & Email Verification (`Password` facade / `password()` helper - broker with hashed `password_reset_tokens`, expiry + throttling, signed reset-link mail, `password.*` routes, `MustVerifyEmail` concern, signed `verification.verify` URLs, `verified` middleware, throttled resend, `EmailVerificationRequest`)
- ✅ Authorization (Gate, policies, `can` middleware, gate-backed validation rules)
- ✅ Filesystem & Uploads (local/public/null disks, S3-compatible cloud disk on optional AWS SDK v3 peers (MinIO, Cloudflare R2, streams, visibility, presigned temporary URLs), path-traversal protection, atomic writes, multipart parsing, UploadedFile storage, upload validation rules)
- ✅ Image Processing (`Image` facade / manager - Laravel-shaped immutable transformation descriptors (resize, scale, crop, cover, contain, orient, rotate, flips, grayscale, blur, sharpen) applied in declaration order by `ImagePipeline`, path/Buffer/stream inputs with magic-byte format detection, Buffer/data-URL/save/streamed-and-inline/download response outputs with explicit format/quality/metadata, header-level pixel & byte budgets that reject oversized sources before decoding, clear validation exceptions, and the optional `sharp` peer dependency behind an extensible `ImageDriver` contract)
- ✅ Mail (Mailables rendered through the view system, smtp/log/array/failover transports, storage-disk attachments, queued delivery, fakes & assertions)
- ✅ Notifications (mail/database/broadcast channels, `Notifiable` models, on-demand routing, stored `DatabaseNotification` rows, queued sends, `NotificationSent`/`NotificationFailed` events, fakes & assertions)
- ✅ HTTP Client (`Http` facade / `http()` helper - fluent PendingRequest, verbs, JSON/form/multipart bodies, auth headers, digest challenge, sinks, retries with backoff, `throw`/`throwIf`/`retryWhen` hooks, fakes with pattern stubs, sequences & assertions, pluggable `Transport` over Node's `fetch`)
- ✅ Process Execution (`Process` facade - Laravel-shaped `PendingProcess`/`InvokedProcess`/`ProcessResult` over `node:child_process`: shell-free array commands, explicit string-shell, `path`/`input`/`env` (with removal)/`timeout`/`idleTimeout`/`forever`/`quietly`/`tty`, real-time output callbacks, signals, incremental output, `wait`/`waitUntil`, failed/timeout/start exceptions, and `dispose()` child cleanup; pools and pipes over the same builder; and process fakes - `fake`/`result`/`sequence`/`describe`, `assertRan`/`assertRanTimes`/`assertDidntRun`/`assertRanInOrder`, `preventStrayProcesses`)
- ✅ Concurrent Tasks (`Concurrency` facade - Laravel-shaped `run(tasks, timeout?)`/`defer(tasks)` over `process` (supervised `node -e` children), `worker` (`worker_threads`) and `sync` drivers: positional/named results, per-task timeouts with sibling cleanup, deterministic function serialization that rejects captured lexical state, structured-clone-safe transfer, module tasks as the documented alternative, after-response deferred execution with per-request isolation + exception-handler reporting, and dispose/no-orphan guarantees)
- ✅ Localization (Translator with `:name` replacement, `|` pluralization & `{n}`/`[min,max]` specs, locale fallback chain, JSON + nested object/TS language files, `package::file.key` namespaces, `__()` / `trans_choice()`, `Lang` facade, `Accept-Language` middleware, translated validation messages, `lang:publish`)
- ✅ Broadcasting (`Broadcast` facade / `broadcast()` helper - log/null/pusher drivers over the HTTP client, `ShouldBroadcast`/`ShouldBroadcastNow` events with `broadcastOn`/`broadcastAs`/`broadcastWith`/`broadcastWhen`/`broadcastQueue`, channel + presence authorization callbacks, the `/broadcasting/auth` controller & route helper, queued delivery through the queue subsystem, and `Broadcast::fake()` assertions)
- ✅ Testing Framework (TestCase over the real Kernel, RefreshDatabase/DatabaseTransactions, response & database assertions, acting-as, service fakes, time travel)
- ✅ Collections (`Array`-subclass with the Laravel method surface, `EnsembleCollection`) & Support utilities (`Str`, `Arr`, `Number`, global helpers, `Fluent`, `Once`, `Sleep` (faked sleeps + assertions), `Timebox`, `Benchmark`, `Conditionable` / `Macroable` traits, generic `Pipeline`)
- ✅ Timestamps
- ✅ @DynamicRelation Decorator
- ✅ Console Kernel (40+ built-in commands) & Symphony Deploy Tooling (SSH/SCP atomic releases, PM2, provisioning, rollback)

## License

MIT

---

Built with TypeScript. Inspired by Laravel.
