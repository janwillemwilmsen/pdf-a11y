import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (text) => createHash('sha256').update(text).digest();

// Returns a check for the Authorization header, or null when no login is configured.
export function createAuth(user, password, prefix = 'AUTH') {
  if (!user && !password) return null;
  if (!user || !password) throw new Error(`Set both ${prefix}_USER and ${prefix}_PASSWORD, or neither.`);
  if (user.includes(':')) throw new Error(`${prefix}_USER can’t contain a colon.`);
  const expected = digest(`${user}:${password}`);
  return (header = '') => {
    const match = /^Basic (.+)$/i.exec(header);
    // Hashing first gives equal lengths, so the comparison takes constant time.
    return match !== null && timingSafeEqual(digest(Buffer.from(match[1], 'base64').toString('utf8')), expected);
  };
}
