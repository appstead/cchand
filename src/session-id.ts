// A session id is a UUID. Everything that names a session (a command line, a request of the server) is narrowed to
// this type first, so no later code builds a path from text it did not check.

export type SessionId = string & { readonly __brand: 'SessionId' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A lower-case UUID, the form of a session id and of a laptop id. */
export const isUuid = (value: string): boolean => UUID.test(value);

/** The id as a session id, or null when it is anything else (a path, an upper-case or shortened id, a non-string). */
export function parseSessionId(value: unknown): SessionId | null {
  return typeof value === 'string' && UUID.test(value) ? (value as SessionId) : null;
}
