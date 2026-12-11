import { Injectable } from '@nestjs/common';

/**
 * Short-lived store for in-flight WebAuthn challenges.
 * In-memory for single-instance dev; production swaps in a Redis-backed
 * implementation (same interface) so challenges survive across instances.
 */
@Injectable()
export class ChallengeStore {
  private readonly map = new Map<string, { challenge: string; expires: number }>();
  private readonly ttlMs = 5 * 60_000;

  set(key: string, challenge: string): void {
    this.map.set(key, { challenge, expires: Date.now() + this.ttlMs });
  }

  take(key: string): string | null {
    const entry = this.map.get(key);
    this.map.delete(key);
    if (!entry || entry.expires < Date.now()) return null;
    return entry.challenge;
  }
}
