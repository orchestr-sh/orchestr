import type { UrlGenerator } from '@/Routing/UrlGenerator';
import { Facade } from '@/Support/Facade';

/**
 * URL Facade - Static access to the UrlGenerator
 * Illuminate\Support\Facades\URL
 *
 * The generator instance the Router binds to the container under 'url'
 * stands behind the facade, so URL.route('posts.show'), URL.asset(...),
 * URL.current() etc. read exactly like their Laravel counterparts.
 *
 * @example
 * URL.route('posts.show', { post: 1 })
 * URL.asset('build/app.css')
 * URL.full()
 */
class UrlFacade extends Facade {
  protected static getFacadeAccessor(): string {
    return 'url';
  }

  static to: UrlGenerator['to'];
  static secure: UrlGenerator['secure'];
  static asset: UrlGenerator['asset'];
  static secureAsset: UrlGenerator['secureAsset'];
  static assetFrom: UrlGenerator['assetFrom'];
  static route: UrlGenerator['route'];
  static action: UrlGenerator['action'];
  static signedRoute: UrlGenerator['signedRoute'];
  static temporarySignedRoute: UrlGenerator['temporarySignedRoute'];
  static hasValidSignature: UrlGenerator['hasValidSignature'];
  static hasValidRelativeSignature: UrlGenerator['hasValidRelativeSignature'];
  static current: UrlGenerator['current'];
  static previous: UrlGenerator['previous'];
  static full: UrlGenerator['full'];
  static query: UrlGenerator['query'];
  static format: UrlGenerator['format'];
  static formatRoot: UrlGenerator['formatRoot'];
  static formatScheme: UrlGenerator['formatScheme'];
  static isValidUrl: UrlGenerator['isValidUrl'];
  static defaults: UrlGenerator['defaults'];
  static getDefaultParameters: UrlGenerator['getDefaultParameters'];
  static forceScheme: UrlGenerator['forceScheme'];
  static forceHttps: UrlGenerator['forceHttps'];
  static forceRootUrl: UrlGenerator['forceRootUrl'];
  static useOrigin: UrlGenerator['useOrigin'];
  static useAssetOrigin: UrlGenerator['useAssetOrigin'];
  static getRequest: UrlGenerator['getRequest'];
  static setRequest: UrlGenerator['setRequest'];
}

// Create proxy to enable static method calls
export const URL = new Proxy(UrlFacade, {
  get(target, prop) {
    // First try to get from the facade root (the actual UrlGenerator instance)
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
}) as unknown as typeof UrlFacade & UrlGenerator;
