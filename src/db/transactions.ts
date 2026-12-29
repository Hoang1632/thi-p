/**
 * Execute D1 prepared statements atomically in a single SQLite transaction via db.batch().
 */
export async function runAtomicBatch(
  db: D1Database,
  statements: D1PreparedStatement[],
): Promise<D1Result[]> {
  if (statements.length === 0) return [];
  return db.batch(statements);
}
