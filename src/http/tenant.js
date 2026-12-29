import { AppError } from '../errors.js';

/**
 * Which club is this request for? Only the address in the Host header decides. Nothing in the
 * path, the query, the body or another header can name a club, so nothing there can switch it.
 */
export function parseHost(header, rootDomain) {
  if (typeof header !== 'string') return { kind: 'unknown' };
  const host = header.toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host)) return { kind: 'unknown' };
  if (host === rootDomain) return { kind: 'root' };
  if (host.endsWith(`.${rootDomain}`)) {
    const slug = host.slice(0, -rootDomain.length - 1);
    return slug.includes('.') ? { kind: 'unknown' } : { kind: 'club', slug };
  }
  return { kind: 'domain', domain: host };
}

export function tenantHook(db, rootDomain) {
  return async (request) => {
    const host = parseHost(request.headers.host, rootDomain);
    request.site = host.kind;
    request.club = host.kind === 'club' || host.kind === 'domain' ? await db.findClub(host) : null;
  };
}

export async function requireClub(request) {
  if (!request.club) throw new AppError(404, 'unknown_club', 'There is no club at this address');
}

export async function requireRoot(request) {
  if (request.site !== 'root') throw new AppError(404, 'not_found', 'Not found');
}
