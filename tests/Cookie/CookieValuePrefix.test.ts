/**
 * CookieValuePrefix - the name authentication layered onto cookie payloads
 *
 * A pure function of (cookie name, encryption key): the prefix binds an
 * encrypted value to the name it was sealed for, so a payload cannot be
 * replayed under another name, and validate() accepts the current key plus
 * the previous keys of a rotation while rejecting everything else.
 */

import { describe, expect, it } from 'vitest';
import { CookieValuePrefix } from '@/Cookie/CookieValuePrefix';
import { Encrypter } from '@/Encryption/Encrypter';

const keyA = Buffer.alloc(32, 7);
const keyB = Buffer.alloc(32, 3);

describe('CookieValuePrefix', () => {
  it('creates a 41-character hex HMAC prefix ending in a pipe', () => {
    const prefix = CookieValuePrefix.create('theme', keyA);

    expect(prefix).toHaveLength(41);
    expect(prefix).toMatch(/^[0-9a-f]{40}\|$/);
  });

  it('is deterministic per name and key, and differs across both', () => {
    expect(CookieValuePrefix.create('theme', keyA)).toBe(CookieValuePrefix.create('theme', keyA));
    expect(CookieValuePrefix.create('theme', keyA)).not.toBe(CookieValuePrefix.create('other', keyA));
    expect(CookieValuePrefix.create('theme', keyA)).not.toBe(CookieValuePrefix.create('theme', keyB));
  });

  it('strips exactly the prefix again', () => {
    const sealed = CookieValuePrefix.create('theme', keyA) + 'dark';

    expect(CookieValuePrefix.remove(sealed)).toBe('dark');
  });

  it('validates against any of the supplied keys and removes the prefix', () => {
    const sealed = CookieValuePrefix.create('theme', keyB) + 'dark';

    expect(CookieValuePrefix.validate('theme', sealed, [keyA, keyB])).toBe('dark');
  });

  it('refuses a value sealed for another cookie name', () => {
    const sealed = CookieValuePrefix.create('theme', keyA) + 'dark';

    expect(CookieValuePrefix.validate('session', sealed, [keyA])).toBeNull();
  });

  it('refuses a value sealed under an unknown key', () => {
    const foreign = new Encrypter(keyB);
    const sealed = CookieValuePrefix.create('theme', foreign.getKey()) + 'dark';

    expect(CookieValuePrefix.validate('theme', sealed, [keyA])).toBeNull();
  });

  it('refuses values that do not carry a prefix at all', () => {
    expect(CookieValuePrefix.validate('theme', 'just-a-value', [keyA])).toBeNull();
    expect(CookieValuePrefix.validate('theme', '', [keyA])).toBeNull();
  });
});
