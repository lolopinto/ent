// Match the lowercase, hyphenated form returned by PostgreSQL, regardless of
// UUID version. Other spellings may compare equal in SQL but differ as Map keys.
const canonicalUUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export function isCanonicalUUID(id: unknown): id is string {
  return typeof id === "string" && id.length === 36 && canonicalUUID.test(id);
}
