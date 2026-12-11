import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { loadEngagementEnv } from '../config/env.js';

/**
 * The one notification this service sends directly rather than through its
 * outbox: the customer's one-time code for a cash operation.
 *
 * Directly, because an outbox row is a durable copy of its payload, and the
 * code is the one value this service keeps only as a salted hash
 * (`crypto/secrets.ts`); the customer's own inbox is where it is delivered,
 * and nowhere else. It is also the one message somebody is standing at a
 * counter waiting for. If the send fails the agent is told so at once and can
 * ask for the code again — the operation itself is untouched.
 */
const CODE_TEMPLATES: Record<'cash_in' | 'cash_out', string> = {
  cash_in: 'agent.cashin_code',
  cash_out: 'agent.cashout_code',
};

@Injectable()
export class NotifyClient {
  private readonly env = loadEngagementEnv();

  async sendCashCode(
    userId: string,
    kind: 'cash_in' | 'cash_out',
    vars: { code: string; amount: string; fee: string; total: string; agentName: string; agentCode: string; minutes: string },
  ): Promise<void> {
    let res: Response;
    try {
      res = await fetch(`${this.env.NOTIFICATION_SERVICE_URL}/api/v1/notifications/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-key': this.env.INTERNAL_API_KEY },
        body: JSON.stringify({ userId, templateKey: CODE_TEMPLATES[kind], vars }),
        signal: AbortSignal.timeout(5_000),
      });
    } catch (e) {
      throw new ServiceUnavailableException(`Could not send the customer their code: ${(e as Error).message}`);
    }
    if (!res.ok) throw new ServiceUnavailableException(`Could not send the customer their code (${res.status})`);
  }
}
