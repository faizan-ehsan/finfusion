import { type CanActivate, Injectable, NotFoundException } from '@nestjs/common';
import { loadCardEnv } from '../config/env.js';

/**
 * `CARD_NETWORK_SIMULATOR_ENABLED`, enforced at the route (P5.11).
 *
 * A 404 rather than a 403 when the flag is off: a disabled simulator should
 * look like a deployment without one, not like a feature the caller is merely
 * not allowed to use. See the flag's note in `config/env.ts`.
 */
@Injectable()
export class SimulatorEnabledGuard implements CanActivate {
  private readonly enabled = loadCardEnv().CARD_NETWORK_SIMULATOR_ENABLED;

  canActivate(): boolean {
    if (!this.enabled) throw new NotFoundException('Cannot find this route');
    return true;
  }
}
