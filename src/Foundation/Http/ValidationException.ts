import { HttpException } from '@/Foundation/Exceptions/HttpException';
import { MessageBag } from '@/Support/MessageBag';
import { Validator } from './Validator';

/**
 * ValidationException - Laravel's validation exception
 * Illuminate\Validation\ValidationException
 *
 * Thrown when validation fails, carrying the validator's `MessageBag`. As a
 * 422 HttpException the exception handler renders its error bag onto the
 * response as the conventional `{ message, errors: { field: [...] } }`
 * JSON body, and can flash it into the session under the exception's
 * error-bag name for the next (web) request.
 */
export class ValidationException extends HttpException {
  private validator: Validator;

  /**
   * The view error-bag name the failures belong to
   * Laravel: ValidationException::$errorBag
   */
  private errorBagName: string = 'default';

  /**
   * The URL the client should be redirected to with the flashed errors
   * Laravel: ValidationException::$redirectTo
   */
  private redirectToUrl?: string;

  constructor(validator: Validator, message?: string, errorBag: string = 'default') {
    super(422, message || 'The given data was invalid.');
    this.name = 'ValidationException';
    this.validator = validator;
    this.errorBagName = errorBag;

    // Keep instanceof working when the output is down-levelled
    Object.setPrototypeOf(this, ValidationException.prototype);

    // Maintains proper stack trace for where our error was thrown
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, ValidationException);
    }
  }

  /**
   * Create a validation exception from a plain field => messages map
   * Laravel: ValidationException::withMessages()
   */
  static withMessages(messages: Record<string, string | string[]>, message?: string): ValidationException {
    const validator = new Validator({}, {});

    for (const key of Object.keys(messages)) {
      const value = messages[key];
      const list = Array.isArray(value) ? value : [value];

      for (const each of list) {
        validator.errors().add(key, each);
      }
    }

    return new ValidationException(validator, message);
  }

  /**
   * Get the validation error bag
   * Laravel: $exception->errors()
   *
   * @returns {MessageBag}
   */
  errors(): MessageBag {
    return this.validator.errors();
  }

  /**
   * Get the error bag's view name (e.g. `default`, `register`)
   */
  getErrorBag(): string {
    return this.errorBagName;
  }

  /**
   * Set the error bag these failures should be flashed under
   * Laravel: ValidationException::errorBag()
   *
   * @param {string} errorBag
   * @returns {this}
   */
  setErrorBag(errorBag: string): this {
    this.errorBagName = errorBag;
    return this;
  }

  /**
   * Set the URL to redirect to on a validation error
   * Laravel: ValidationException::redirectTo()
   *
   * @param {string} url
   * @returns {this}
   */
  redirectTo(url: string): this {
    this.redirectToUrl = url;
    return this;
  }

  /**
   * The URL flashed redirects should return to, when one was set
   */
  getRedirectUrl(): string | undefined {
    return this.redirectToUrl;
  }

  /**
   * Set the HTTP status code
   *
   * @param {number} status
   * @returns {this}
   */
  setStatus(status: number): this {
    this.status = status;
    return this;
  }

  /**
   * Get the underlying response instance
   * Laravel: ValidationException::getResponse()
   */
  getResponse(): unknown {
    return undefined;
  }

  /**
   * Get the validator instance
   *
   * @returns {Validator}
   */
  getValidator(): Validator {
    return this.validator;
  }
}
