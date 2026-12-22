/**
 * OriginMismatchException - raised by the forgery-protection middleware when a
 * request is rejected on origin grounds alone (`Sec-Fetch-Site` did not
 * establish the request as same-origin and token fallback is disabled), rather
 * than because of a missing or wrong CSRF token.
 *
 * Laravel 13 declares the class as a plain exception and lets the exception
 * handler map it onto a 403 response (`Handler::prepareException`); this
 * framework carries the status on the exception the way its sibling
 * TokenMismatchException carries 419, so the handler renders the error page
 * without a special case.
 *
 * Laravel: Illuminate\Http\Exceptions\OriginMismatchException
 */

import { HttpException } from './HttpException';

export class OriginMismatchException extends HttpException {
  constructor(message: string = 'Origin mismatch.', headers: Record<string, string> = {}, status: number = 403) {
    super(status, message, headers);
    this.name = 'OriginMismatchException';

    // Keep instanceof working when the output is down-levelled
    Object.setPrototypeOf(this, OriginMismatchException.prototype);
  }
}
