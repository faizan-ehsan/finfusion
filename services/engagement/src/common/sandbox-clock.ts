import { Injectable } from '@nestjs/common';
import { loadEngagementEnv } from '../config/env.js';

/**
 * The one place `ENGAGEMENT_SANDBOX_DAY_SECONDS` is read (ADR-019 §6).
 *
 * A loan "day" is 60 seconds in the sandbox and 86 400 in production, so a
 * 30-day loan falls due in half an hour and the whole lifecycle — disbursed,
 * repaid, overdue, written off — can be shown in one sitting. Screens show
 * `dayLengthSeconds` beside those dates, so a "30-day" loan that is due in 30
 * minutes is never shown without saying so.
 */
@Injectable()
export class SandboxClock {
  readonly dayLengthSeconds = loadEngagementEnv().ENGAGEMENT_SANDBOX_DAY_SECONDS;

  addDays(from: Date, n: number): Date {
    return new Date(from.getTime() + n * this.dayLengthSeconds * 1000);
  }

  get accelerated(): boolean {
    return this.dayLengthSeconds !== 86_400;
  }
}
