/**
 * Encrypter Contract
 *
 * Defines the interface every encryption service must satisfy: authenticated
 * encryption of arbitrary values and of plain strings, plus the key access
 * the cookie and signing layers need - the current key for sealing, and all
 * keys (current and retired) for name-authenticated unsealing. Mirrors
 * Illuminate\Contracts\Encryption\Encrypter.
 */
export interface Encrypter {
  /**
   * Encrypt a value, JSON-serialising it first when `serialize` is on
   * Laravel: Crypt::encrypt()
   */
  encrypt(value: unknown, serialize?: boolean): string;

  /**
   * Decrypt a payload produced by encrypt(), undoing the serialisation when
   * `unserialize` is on; payloads sealed with any of `getAllKeys()` decrypt
   * Laravel: Crypt::decrypt()
   */
  decrypt<T = any>(payload: string, unserialize?: boolean): T;

  /**
   * Encrypt a string without any serialisation layer
   * Laravel: Crypt::encryptString()
   */
  encryptString(value: string): string;

  /**
   * Decrypt a payload produced by encryptString(), insisting the plaintext
   * is a string
   * Laravel: Crypt::decryptString()
   */
  decryptString(payload: string): string;

  /**
   * The raw bytes of the current key - the one new payloads seal with
   * Laravel: Encrypter::getKey()
   */
  getKey(): Buffer;

  /**
   * The keys decryption accepts, current first: rotation keeps retired keys
   * open without ever encrypting under them
   * Laravel: Encrypter::getAllKeys()
   */
  getAllKeys(): Buffer[];
}
