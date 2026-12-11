import type { EngagementDb } from './db.module.js';

/**
 * Anything that can run a query: the database handle, or a transaction opened
 * on it. Helpers that write an audit row or an outbox row take one of these, so
 * the row lands in the caller's transaction — an event for a change that rolled
 * back is the outbox pattern's one unforgivable failure.
 */
export type Executor = Pick<EngagementDb['db'], 'insert' | 'select' | 'update' | 'delete' | 'execute'>;
