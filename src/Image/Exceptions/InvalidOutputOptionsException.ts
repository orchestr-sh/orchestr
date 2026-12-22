import { ImageException } from './ImageException';

/**
 * InvalidOutputOptionsException - the requested output format, quality or
 * metadata mode is not usable; the message names the offending value and the
 * accepted set
 */
export class InvalidOutputOptionsException extends ImageException {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'InvalidOutputOptionsException';
  }
}
