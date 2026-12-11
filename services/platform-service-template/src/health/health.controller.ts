import { Controller, Get } from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import {
  HealthCheck,
  HealthCheckService,
  type HealthIndicatorFunction,
} from '@nestjs/terminus';
import { Public } from '../auth/decorators.js';
import { HEALTH_INDICATORS } from './health.tokens.js';
import { Inject, Logger, Optional } from '@nestjs/common';

/**
 * Liveness (`/health/live`) and readiness (`/health/ready`) probes.
 * Liveness = process is up. Readiness = dependencies (db, redis, kafka…) are usable.
 * Services register readiness indicators via the HEALTH_INDICATORS token.
 */
@Controller('health')
export class HealthController {
  private readonly logger = new Logger('HealthController');

  /*
   * `@Optional()` stays — a service with no dependencies (the gateway) has no
   * indicators, and that is a legitimate readiness of "the process is up".
   *
   * But the empty case is logged, because it is also exactly what a *wiring
   * mistake* looks like. From Phase 0 to P5.10 every one of the seven
   * database-backed services provided a Postgres indicator under
   * `HEALTH_INDICATORS` and forgot to export it from its `@Global()` DbModule.
   * Nest resolved the optional token to nothing, the `[]` default applied, and
   * `/health/ready` answered `{"status":"ok","details":{}}` on every service —
   * ready to take traffic with the database down. Nothing failed, nothing
   * logged, and every probe was green.
   *
   * One line at boot would have named it on day one. `scripts/verify-health.mjs`
   * now checks the running services for the `database` key as well, since a log
   * line is only as good as whoever reads it.
   */
  constructor(
    private readonly health: HealthCheckService,
    @Optional() @Inject(HEALTH_INDICATORS) private readonly indicators: HealthIndicatorFunction[] = [],
  ) {
    if (this.indicators.length === 0) {
      this.logger.warn(
        'No readiness indicators registered — /health/ready will report ready without checking ' +
          'any dependency. If this service has a database, export HEALTH_INDICATORS from its DbModule.',
      );
    }
  }

  @Public()
  @Get('live')
  @ApiExcludeEndpoint()
  live(): { status: string } {
    return { status: 'ok' };
  }

  @Public()
  @Get('ready')
  @ApiExcludeEndpoint()
  @HealthCheck()
  ready() {
    return this.health.check(this.indicators);
  }
}
