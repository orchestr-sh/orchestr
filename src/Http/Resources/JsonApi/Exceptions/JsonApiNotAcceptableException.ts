/**
 * JsonApiNotAcceptableException
 *
 * The 406 raised when a request's Accept header excludes the JSON:API media
 * type, the way the spec requires servers to reject documents the client
 * cannot consume (§7).
 * Laravel: the 406 response Illuminate's JsonApi layer negotiates
 */

import { HttpException } from '@/Foundation/Exceptions/HttpException';
import { JSON_API_MEDIA_TYPE } from '../types';

export class JsonApiNotAcceptableException extends HttpException {
  constructor(message: string, headers: Record<string, string> = {}) {
    super(406, message, headers);
    this.name = 'JsonApiNotAcceptableException';

    // Keep instanceof working when the output is down-levelled
    Object.setPrototypeOf(this, JsonApiNotAcceptableException.prototype);
  }

  /**
   * The request accepts nothing this endpoint can serve
   */
  static forAcceptHeader(accept: string): JsonApiNotAcceptableException {
    return new JsonApiNotAcceptableException(
      `The requested media type [${accept}] is not acceptable; this endpoint serves ${JSON_API_MEDIA_TYPE}.`,
      { Accept: JSON_API_MEDIA_TYPE }
    );
  }
}
