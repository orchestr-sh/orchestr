import { Router } from '@/Routing/Router';
import { Facade } from '@/Support/Facade';

/**
 * Route Facade - Static access to the Router
 * Usage: Route.get('/path', handler)
 */
class RouteFacade extends Facade {
  protected static getFacadeAccessor(): string {
    return 'router';
  }

  static get: Router['get'];
  static post: Router['post'];
  static put: Router['put'];
  static patch: Router['patch'];
  static delete: Router['delete'];
  static options: Router['options'];
  static any: Router['any'];
  static match: Router['match'];
  static group: Router['group'];
  static bind: Router['bind'];
  static model: Router['model'];
  static scopeBindings: Router['scopeBindings'];
  static where: Router['where'];
  static pattern: Router['pattern'];
  static fallback: Router['fallback'];
  static resource: Router['resource'];
  static resources: Router['resources'];
  static apiResource: Router['apiResource'];
  static apiResources: Router['apiResources'];
  static singleton: Router['singleton'];
  static singletons: Router['singletons'];
  static apiSingleton: Router['apiSingleton'];
  static apiSingletons: Router['apiSingletons'];
  static softDeletableResources: Router['softDeletableResources'];
  static view: Router['view'];
  static redirect: Router['redirect'];
  static permanentRedirect: Router['permanentRedirect'];
  static controller: Router['controller'];
  static prefix: Router['prefix'];
  static domain: Router['domain'];
  static name: Router['name'];
  static as: Router['as'];
  static middleware: Router['middleware'];
  static withoutMiddleware: Router['withoutMiddleware'];
  static can: Router['can'];
  static url: Router['url'];
  static signedRoute: Router['signedRoute'];
  static temporarySignedRoute: Router['temporarySignedRoute'];
  static hasValidSignature: Router['hasValidSignature'];
  static current: Router['current'];
  static currentRouteName: Router['currentRouteName'];
}

// Create proxy to enable static method calls
export const Route = new Proxy(RouteFacade, {
  get(target, prop) {
    // First try to get from the facade root (the actual Router instance)
    try {
      const root = (target as any).getFacadeRoot();
      if (root && prop in root) {
        const value = root[prop];
        if (typeof value === 'function') {
          return (...args: any[]) => value.apply(root, args);
        }
        return value;
      }
    } catch (error) {
      // Facade root not available yet, fall through
    }

    // Fall back to static properties/methods of the Facade class itself
    if (typeof prop === 'string' && prop in target) {
      const value = (target as any)[prop];
      if (typeof value === 'function') {
        return value.bind(target);
      }
      return value;
    }

    return undefined;
  },
}) as unknown as typeof RouteFacade & Omit<Router, 'app'>;
