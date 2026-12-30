// Fits the menu to who is looking: a way to sign out, or for visitors only what they can open.
import { api, el } from './shared.js';

const nav = document.querySelector('nav[aria-label=Main]');

try {
  const { role, logins } = await api('/api/session');
  for (const link of nav.querySelectorAll('a')) {
    const path = link.getAttribute('href');
    if (path === '/admin' ? !logins.admin : !role && !['/', '/help'].includes(path)) link.remove();
  }
  if (!role) {
    nav.querySelector('a[href="/admin"]')?.remove();
    nav.append(el('a', { href: '/#login', textContent: 'Sign in' }));
  } else if (logins.user || role === 'admin') {
    const button = el('button', { type: 'button', className: 'sign-out', textContent: 'Sign out' });
    button.addEventListener('click', async () => {
      await api('/api/logout', { method: 'POST' });
      location.href = '/';
    });
    nav.append(button);
  }
} catch { /* the menu stays as it is */ }
