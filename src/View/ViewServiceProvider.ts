/**
 * ViewServiceProvider
 *
 * Registers view services into the container.
 * Mirrors Laravel's Illuminate\View\ViewServiceProvider
 */

import { join } from 'path';
import { ServiceProvider } from '@/Foundation/ServiceProvider';
import { context, csrf_token, session } from '@/Support/helpers';
import { ViewCache } from './Compilers/ViewCache';
import { CompilerEngine } from './Engines/CompilerEngine';
import { ViewFactory } from './ViewFactory';

export interface ViewConfig {
  /**
   * Paths to search for view files.
   * Defaults to [{basePath}/resources/views]
   */
  paths?: string[];

  /**
   * File extensions to try, in order.
   * Defaults to ['.html', '.orchestr.html']
   */
  extensions?: string[];

  /**
   * Where compiled templates are cached.
   * Defaults to [{basePath}/storage/framework/views]
   */
  cachePath?: string;

  /**
   * Disable the compiled-view cache entirely (useful in development/tests).
   * Defaults to true.
   */
  cache?: boolean;
}

export class ViewServiceProvider extends ServiceProvider {
  /**
   * Register view services
   */
  register(): void {
    this.app.singleton('view', () => {
      const config = this.getConfig();

      const engine = new CompilerEngine({
        cache: config.cache ? new ViewCache(config.cachePath) : null,
      });
      const factory = new ViewFactory(engine, config.paths, config.extensions);

      // Wire the engine back to the factory so @include / @extends / @each /
      // @component resolve names, and the framework-level directives reach
      // the container-backed services they mirror in Laravel.
      engine.setResolver(factory);
      engine.setContainer(this.app as never);
      engine.setCsrfTokenResolver(() => {
        try {
          return csrf_token();
        } catch {
          return '';
        }
      });
      engine.setEnvironmentResolver((names) => this.app.environment(...names));
      engine.setAuthResolver((guard) => {
        if (!this.app.bound('auth')) {
          return false;
        }
        const auth = this.app.make<{ guard: (name?: string) => { check: () => boolean | Promise<boolean> } }>('auth');
        return auth.guard(guard).check();
      });
      engine.setGateResolver(async (mode, abilities, args) => {
        if (!this.app.bound('gate')) {
          return false;
        }
        const gate = this.app.make<{
          check: (abilities: string | string[], args?: any) => Promise<boolean>;
        }>('gate');
        const granted = await gate.check(mode === 'canany' ? abilities : abilities[0], args);
        return mode === 'cannot' ? !granted : granted;
      });
      engine.setSessionResolver(() => {
        try {
          return session();
        } catch {
          return null;
        }
      });
      engine.setContextResolver((key, fallback) => {
        try {
          return context(key as string, fallback);
        } catch {
          return undefined;
        }
      });

      return factory;
    });
  }

  /**
   * Get the view configuration
   */
  protected getConfig(): Required<ViewConfig> {
    const basePath = this.app.getBasePath();

    try {
      const configService = this.app.make('config') as any;
      const viewConfig = configService?.items?.view || configService?.get?.('view');

      if (viewConfig) {
        return {
          paths: viewConfig.paths ?? [join(basePath, 'resources/views')],
          extensions: viewConfig.extensions ?? ['.html', '.orchestr.html'],
          cachePath: viewConfig.cachePath ?? viewConfig.cache_path ?? join(basePath, 'storage/framework/views'),
          cache: viewConfig.cache ?? true,
        };
      }
    } catch {
      // Config service not available yet
    }

    return {
      paths: [join(basePath, 'resources/views')],
      extensions: ['.html', '.orchestr.html'],
      cachePath: join(basePath, 'storage/framework/views'),
      cache: true,
    };
  }
}
