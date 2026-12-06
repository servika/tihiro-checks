import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Access keys: a client's, which submits batches, and a worker's, which takes files to run. Only a digest of each is
 * kept, so the coordinator's volume does not hold a key that works.
 */

/** What a key starts with, by role: readable in a list, and never one for the other. */
export const KEY_PREFIX = Object.freeze({ client: 'tck_', worker: 'tcw_' });

/**
 * A new key
 * @param {'client'|'worker'} role - Who holds it
 * @returns {string} The key, shown once
 */
export function newKey(role) {
  return `${KEY_PREFIX[role]}${randomBytes(32).toString('base64url')}`;
}

/**
 * The digest a key is kept as
 * @param {string} key - The key
 * @returns {string} Hex SHA-256
 */
export function digestOf(key) {
  return createHash('sha256').update(key).digest('hex');
}

/**
 * Whether two digests are the same, in constant time
 * @param {string} one - A digest
 * @param {string} other - Another
 * @returns {boolean} True when equal
 */
export function sameDigest(one, other) {
  const a = Buffer.from(one, 'hex');
  const b = Buffer.from(other, 'hex');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

/**
 * The key a request carries
 * @param {string|undefined} header - Its Authorization header
 * @returns {string|null} The key after "Bearer "; null when there is none
 */
export function keyIn(header) {
  const found = /^Bearer (\S{10,200})$/.exec(header ?? '');
  return found ? found[1] : null;
}
