/**
 * MakeResourceCommand
 *
 * Create a new JSON resource class. `--collection` switches to the
 * collection stub - the same one `make:collection` (the subclass in
 * MakeCollectionCommand) renders by default - so the collection
 * placeholders live here once (DRY). `--json-api` switches to the JSON:API
 * resource stub.
 * Mirrors Laravel's `php artisan make:resource`.
 */

import { existsSync } from 'fs';
import { CommandOptions } from '@/Console/Command';
import { typeForResourceClass } from '@/Http/Resources/JsonApi/Identification';
import { GeneratorCommand, GeneratorContext } from '../Generators/GeneratorCommand';
import { StubReplacements } from '../Generators/Stub';

export class MakeResourceCommand extends GeneratorCommand {
  signature = 'make:resource {name} {--collection} {--json-api} {--force}';
  description = 'Create a new resource class';

  protected artifact = 'Resource';

  protected stubName(context: GeneratorContext, options: CommandOptions): string {
    if (this.jsonApiWanted(options)) {
      return 'json-api-resource';
    }

    return this.collectionWanted(options) ? 'collection' : 'resource';
  }

  protected targetDirectory(options: CommandOptions): string {
    return this.app.path('Http/Resources');
  }

  protected replacements(context: GeneratorContext, options: CommandOptions): StubReplacements {
    if (this.jsonApiWanted(options)) {
      return { type: this.jsonApiType(context.className) };
    }

    return this.collectionWanted(options) ? this.collectionReplacements(context) : {};
  }

  protected collectionWanted(options: CommandOptions): boolean {
    return this.flag(options, 'collection');
  }

  /**
   * `--json-api` arrives under its signature name from a kernel run and
   * camelCased from direct programmatic calls.
   */
  protected jsonApiWanted(options: CommandOptions): boolean {
    return this.flag(options, 'json-api') || this.flag(options, 'jsonApi');
  }

  /**
   * The resource type the JSON:API stub starts from, derived exactly the
   * way JsonApiResource derives it when toType() is not overridden.
   */
  private jsonApiType(className: string): string {
    return typeForResourceClass(className) || 'resources';
  }

  /**
   * Wire a collection to the resource named after it: `PostCollection`
   * maps to `PostResource`, names that already end in `Resource` map to
   * themselves, and anything else gains the suffix. When that sibling file
   * exists the import and the `collects` declaration go in proper;
   * otherwise they stay commented so the generated code still compiles.
   */
  private collectionReplacements(context: GeneratorContext): StubReplacements {
    const resource = this.resourceName(context.className);

    const resourcePath = `${context.directory}/${resource}.ts`;

    if (!existsSync(resourcePath)) {
      return {
        resource,
        resource_import: `// import { ${resource} } from './${resource}';`,
        collects: `// protected static collects = ${resource};`,
      };
    }

    return {
      resource,
      resource_import: `import { ${resource} } from './${resource}';`,
      collects: `protected static collects = ${resource};`,
    };
  }

  private resourceName(className: string): string {
    if (className.endsWith('Resource')) {
      return className;
    }

    if (className.endsWith('Collection')) {
      return `${className.slice(0, -'Collection'.length)}Resource`;
    }

    return `${className}Resource`;
  }
}
