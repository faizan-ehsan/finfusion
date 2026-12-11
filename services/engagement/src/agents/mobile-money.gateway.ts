import { Injectable } from '@nestjs/common';
import { NotifyClient } from '../clients/notify.client.js';

/**
 * What a cash operation's one-time code carries to the customer.
 *
 * Amounts are rupee strings, already formatted: the gateway delivers words, it
 * does not do money.
 */
export interface CashCodeDelivery {
  customerUserId: string;
  kind: 'cash_in' | 'cash_out';
  code: string;
  amount: string;
  fee: string;
  total: string;
  agentName: string;
  agentCode: string;
  minutes: string;
}

/**
 * The port between FinFusion's agent network and a mobile-money operator's
 * rails — M07 §1, "mobile-money-agents behind `MobileMoneyGateway`", and doc
 * 07's simulation gateways ("… CardNetwork, **MobileMoney**, Remittance …").
 *
 * ## What crosses it
 *
 * A licensed deployment would run its agents on an operator's switch — a
 * JazzCash- or Easypaisa-style branchless-banking network — and the part of a
 * cash operation that leaves FinFusion is the customer's authorisation: the
 * one-time code reaches the customer by the operator's SMS or USSD channel,
 * and nothing posts until the agent types it back. So that is the port's one
 * operation. The money never crosses it: the float, the customer's wallet and
 * the commission are ledger accounts (S31, S32), posted by `CashService`
 * whichever gateway is plugged in.
 *
 * ## The sandbox adapter
 *
 * `SandboxMobileMoneyGateway` delivers the code to the customer's in-app
 * inbox and push (category `security`, so it cannot be muted), through the
 * notification service — the same message a real SMS would carry. Swapping in
 * an operator's adapter is a provider binding in `app.module.ts`; `CashService`
 * does not change. Which operator, and whether it is an SMS provider or a full
 * switch, is an integration question for Phase 13 (`docs/threat-model/
 * m07-engagement.md` §4).
 */
export abstract class MobileMoneyGateway {
  /** The channel's name, for logs and the operation's receipt. */
  abstract readonly channel: string;

  /**
   * Delivers the code. Throws when it could not be delivered — the operation
   * then stays waiting and the agent can resend; the code is never stored in
   * clear anywhere a retry could read it from.
   */
  abstract deliverCode(delivery: CashCodeDelivery): Promise<void>;
}

/** The sandbox's operator: the code goes to the customer's FinFusion inbox and phone. */
@Injectable()
export class SandboxMobileMoneyGateway extends MobileMoneyGateway {
  readonly channel = 'sandbox-inbox';

  constructor(private readonly notify: NotifyClient) {
    super();
  }

  deliverCode(d: CashCodeDelivery): Promise<void> {
    return this.notify.sendCashCode(d.customerUserId, d.kind, {
      code: d.code,
      amount: d.amount,
      fee: d.fee,
      total: d.total,
      agentName: d.agentName,
      agentCode: d.agentCode,
      minutes: d.minutes,
    });
  }
}
