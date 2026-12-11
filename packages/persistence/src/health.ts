import { Injectable } from '@nestjs/common';
import { HealthIndicator, type HealthIndicatorResult, HealthCheckError } from '@nestjs/terminus';
import type postgres from 'postgres';

/**
 * Terminus readiness indicator that pings Postgres with `SELECT 1`.
 * Register a service's client via `setClient` in its DB module.
 */
@Injectable()
export class DatabaseHealthIndicator extends HealthIndicator {
  private client: postgres.Sql | null = null;

  setClient(client: postgres.Sql): void {
    this.client = client;
  }

  async pingCheck(key = 'database'): Promise<HealthIndicatorResult> {
    try {
      if (!this.client) throw new Error('database client not initialized');
      await this.client`SELECT 1`;
      return this.getStatus(key, true);
    } catch (err) {
      throw new HealthCheckError(
        'Database check failed',
        this.getStatus(key, false, { message: (err as Error).message }),
      );
    }
  }
}
