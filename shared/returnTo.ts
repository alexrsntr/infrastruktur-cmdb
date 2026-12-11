/**
 * Where to go after signing in: only pages of this app.
 * Browsers read "/\evil.example", "/<tab>/evil.example" and – after resolving dot segments – "/.//evil.example"
 * like "//evil.example", which is another site. Used by the server (Microsoft sign-in) and the login page.
 */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || /[\\\x00-\x1f]/.test(value)) return '/';
  try {
    const url = new URL(value, 'https://cmdb.invalid');
    if (url.host !== 'cmdb.invalid' || url.pathname.startsWith('//')) return '/';
  } catch {
    return '/';
  }
  return value;
}
