/**
 * ImageResponse - a transport-independent binary HTTP response carrying one
 * already-encoded image buffer
 *
 * The buffer produced by the pipeline is held by reference and written straight
 * onto the Node transport, so an image response never re-encodes or copies the
 * payload a second time. Extends ResponseObject so controllers and middleware
 * treat it like JsonResponse/RedirectResponse/StreamedResponse.
 *
 * Laravel: Illuminate\Http\Response built around image content
 */

import type { Response } from '@/Routing/Response';
import { ResponseObject } from '@/Routing/Responses';

export class ImageResponse extends ResponseObject {
  /**
   * The encoded image bytes; `content` stays null because the body is binary
   */
  public body: Buffer;

  constructor(body: Buffer, headers: Record<string, string> = {}, status: number = 200) {
    super(null, status, { 'Content-Type': 'application/octet-stream', ...headers });
    this.body = body;
  }

  /**
   * Write the status, headers and the single buffer onto the response writer
   */
  override async sendTo(response: Response): Promise<void> {
    if (response.finished) {
      return;
    }

    response.status(this.status);
    response.headers(this.headers);
    response.send(this.body);
  }
}
