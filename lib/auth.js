import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const COOKIE = 'session';
const DAYS = 14;
const TRIES = 10; // wrong passwords per visitor
const WAIT_MS = 15 * 60_000; // until the count starts again

const digest = (text) => createHash('sha256').update(text).digest();

function readLogin(user, password, prefix) {
  if (!user && !password) return null;
  if (!user || !password) throw new Error(`Set both ${prefix}_USER and ${prefix}_PASSWORD, or neither.`);
  return JSON.stringify([user, password]);
}

// Signs people in as 'user' or 'admin' with a cookie. An admin can do everything a user can.
// Without a login for users, everyone counts as one.
export function createAuth({ store, authUser, authPassword, adminUser, adminPassword }) {
  const logins = { admin: readLogin(adminUser, adminPassword, 'ADMIN'), user: readLogin(authUser, authPassword, 'AUTH') };
  const wrong = new Map(); // visitor -> { count, since }

  // The database only gets this fingerprint, which is useless without the cookie. The password is part of it,
  // so a new password ends all sessions made with the old one.
  const fingerprint = (token, role) => createHmac('sha256', token).update(`${role}:${logins[role]}`).digest('hex');
  const tokenOf = (req) => new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]{43})(?:;|$)`).exec(req.headers.cookie ?? '')?.[1];

  // The proxy adds the visitor's address at the end; anything before that can be made up.
  const visitor = (req) => req.headers['x-forwarded-for']?.split(',').at(-1).trim() || req.socket.remoteAddress;
  const cookie = (req, value, seconds) =>
    `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`;

  return {
    logins: { user: Boolean(logins.user), admin: Boolean(logins.admin) },

    role(req) {
      const token = tokenOf(req);
      const found = token && ['admin', 'user'].find((role) => logins[role] && store.hasSession(fingerprint(token, role)));
      return found || (logins.user ? null : 'user');
    },

    // Returns { role, cookie }, or { wait: true } after too many wrong passwords, or null.
    signIn(req, user, password) {
      const now = Date.now(), from = visitor(req);
      for (const [key, { since }] of wrong) if (now - since > WAIT_MS) wrong.delete(key);
      if (wrong.get(from)?.count >= TRIES) return { wait: true };
      const given = digest(JSON.stringify([user, password]));
      // Hashing first gives equal lengths, so the comparison takes constant time.
      const role = ['admin', 'user'].filter((name) => logins[name] && timingSafeEqual(given, digest(logins[name])))[0];
      if (!role) {
        const { count, since } = wrong.get(from) ?? { count: 0, since: now };
        wrong.set(from, { count: count + 1, since });
        return null;
      }
      wrong.delete(from);
      const token = randomBytes(32).toString('base64url');
      store.addSession(fingerprint(token, role), now + DAYS * 86_400_000);
      return { role, cookie: cookie(req, token, DAYS * 86_400) };
    },

    // Ends the session and returns the cookie that clears it.
    signOut(req) {
      const token = tokenOf(req);
      if (token) for (const role of ['admin', 'user']) store.removeSession(fingerprint(token, role));
      return cookie(req, '', 0);
    },
  };
}
