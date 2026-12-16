import type { ApiClient } from './client.js';

/** A Cognigy user as `cgy pull` names them in commits. */
export interface CognigyUser {
  name: string;
  email: string;
}

/**
 * Reads a user's name and email (GET /v2.0/users/{id}). The email is in
 * `email`, or in `id` (where the platform returns it). Undefined when the
 * user cannot be read: the key may lack the right to read users, or the user
 * was deleted.
 */
export async function readUser(api: ApiClient, userId: string): Promise<CognigyUser | undefined> {
  const u = await api.get<Record<string, unknown>>('core', `/users/${userId}`);
  const email = [u?.email, u?.id].find((v): v is string => typeof v === 'string' && v.includes('@'));
  const name = typeof u?.name === 'string' && u.name.trim() ? u.name.trim() : undefined;
  if (!email && !name) return undefined;
  return { name: name ?? (email as string), email: email ?? `${userId}@users.cognigy.invalid` };
}
