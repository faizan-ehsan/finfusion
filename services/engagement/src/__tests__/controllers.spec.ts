import { StreamableFile, UnauthorizedException } from '@nestjs/common';
import { describe, expect, it, vi, type Mock } from 'vitest';
import { DomainError, ErrorCode } from '@finfusion/dto';
import type { AuthUser } from '@finfusion/platform';
import { AdminAgentsController, AgentsController, type HeaderSink } from '../agents/agents.controller.js';
import type { AgentsService } from '../agents/agents.service.js';
import type { CashService } from '../agents/cash.service.js';
import type { AgentReportsService } from '../agents/agent-reports.service.js';
import type { IdempotencyService } from '../common/idempotency.service.js';
import { AdminLoansController, LoansController } from '../loans/loans.controller.js';
import type { LoansService } from '../loans/loans.service.js';
import {
  AdminCampaignsController,
  AdminRewardsController,
  InternalRewardsController,
  MissionsController,
  PromoController,
  ReferralsController,
  RewardsController,
} from '../rewards/rewards.controller.js';
import type { RewardsService } from '../rewards/rewards.service.js';
import type { ProgramsService } from '../rewards/programs.service.js';
import type { CampaignsService } from '../rewards/campaigns.service.js';
import { StatementsController } from '../statements/statements.controller.js';
import type { StatementsService } from '../statements/statements.service.js';
import { loadEngagementEnv } from '../config/env.js';

/**
 * The controllers, tested as the thin wiring they are (merchant's
 * `controllers.spec.ts` gives the reasons). What is worth proving here:
 *
 * - **who** — every route acts on the signed-in person (`sub`), never on an id
 *   from the body, and a request with no subject is refused before any work;
 * - **argument order** — a swapped agent id and document id type-check and fail
 *   as a 404 at the counter;
 * - **the step-up claim** reaches the service on every money route that needs it;
 * - **idempotency** — every money-moving POST goes through it with
 *   `required: true`, and each route has its *own* scope, so a key can never
 *   replay one route's answer on another;
 * - **reviewer routes** check the reviewer before reading anything;
 * - **attachments** are sent as attachments, never inline.
 *
 * What the services *do* is proven against Postgres in the `.int` suites.
 */

/** A service whose every method records its arguments and answers `{ method, args }`. */
function fake<T>(): { svc: T; fn: (name: string) => Mock } {
  const fns = new Map<string, Mock>();
  const get = (name: string): Mock => {
    if (!fns.has(name)) fns.set(name, vi.fn(async (...args: unknown[]) => ({ method: name, args })));
    return fns.get(name)!;
  };
  const svc = new Proxy({}, { get: (_t, name) => (typeof name === 'string' ? get(name) : undefined) });
  return { svc: svc as T, fn: get };
}

/** Idempotency that runs the work and remembers how it was asked. */
function idem() {
  const calls: Array<{ scope: { userId: string; route: string }; key: string | undefined; body: unknown; required: boolean }> = [];
  const svc = {
    run: vi.fn(async (scope: { userId: string; route: string }, key: string | undefined, body: unknown, work: () => Promise<unknown>, opts: { required: boolean }) => {
      calls.push({ scope, key, body, required: opts.required });
      return work();
    }),
  };
  return { svc: svc as unknown as IdempotencyService, calls };
}

function sink(): HeaderSink & { headers: Record<string, string> } {
  const out = { headers: {} as Record<string, string>, set: (h: Record<string, string>) => Object.assign(out.headers, h) };
  return out;
}

const U = 'user-1';
const user = { sub: U, tier: 'tier2', stepUp: true } as unknown as AuthUser;
const plain = { sub: U, tier: 'tier1' } as unknown as AuthUser;
const A = '00000000-0000-4000-8000-0000000000a1';
const D = '00000000-0000-4000-8000-0000000000d1';
const T = '00000000-0000-4000-8000-0000000000f1';
const FILE = { body: Buffer.from('%PDF-1.4'), filename: 'paper.pdf', contentType: 'application/pdf' };

function expectAttachment(res: { headers: Record<string, string> }, filename: string) {
  expect(res.headers['content-disposition']).toBe(`attachment; filename="${filename}"`);
  expect(res.headers['x-content-type-options']).toBe('nosniff');
  expect(res.headers['cache-control']).toBe('private, no-store');
}

// --- The agent's own routes ---------------------------------------------------------

function agentApi() {
  const agents = fake<AgentsService>();
  const cash = fake<CashService>();
  const reports = fake<AgentReportsService>();
  const id = idem();
  const ctl = new AgentsController(agents.svc, id.svc, cash.svc, reports.svc);
  return { ctl, agents, cash, reports, id };
}

describe('AgentsController', () => {
  it('reads and writes the application as the signed-in person', async () => {
    const { ctl, agents } = agentApi();
    const dto = { businessName: 'Raza Store', shopAddress: 'Main Bazaar', city: 'Lahore', phone: '03001234567', requestedKind: 'agent' } as never;
    const upload = { originalname: 'cnic.png', mimetype: 'image/png', size: 9, buffer: Buffer.alloc(9) };
    await ctl.me(user);
    await ctl.onboard(user, dto);
    await ctl.document(user, upload, { kind: 'cnic_front' });
    await ctl.submit(user, { agreementAccepted: true });
    await ctl.decline(user);
    expect(agents.fn('me')).toHaveBeenCalledWith(U, 'tier2');
    expect(agents.fn('saveApplication')).toHaveBeenCalledWith(U, { ...(dto as object) });
    expect(agents.fn('addDocument')).toHaveBeenCalledWith(U, 'cnic_front', upload);
    expect(agents.fn('submit')).toHaveBeenCalledWith(U, 'tier2', true);
    expect(agents.fn('declineInvitation')).toHaveBeenCalledWith(U);
  });

  it('sends one of your own papers as an attachment, and nobody else’s', async () => {
    const { ctl, agents } = agentApi();
    agents.fn('rowOfOwner').mockResolvedValueOnce({ id: A });
    agents.fn('documentFile').mockResolvedValueOnce(FILE);
    const res = sink();
    expect(await ctl.ownDocument(user, D, res)).toBeInstanceOf(StreamableFile);
    expect(agents.fn('documentFile')).toHaveBeenCalledWith(A, D);
    expectAttachment(res, 'paper.pdf');
    expect(res.headers['content-length']).toBe(String(FILE.body.length));

    agents.fn('rowOfOwner').mockResolvedValueOnce(null);
    await expect(ctl.ownDocument(user, D, sink())).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
  });

  it('runs every money route through idempotency, with its own scope and the step-up claim', async () => {
    const { ctl, agents, cash, id } = agentApi();
    const op = { customer: '@ayesha', amount: '5000' } as never;
    await ctl.topUp(user, 'key-topup-1', { amount: '20000' });
    await ctl.cashIn(user, 'key-in-0001', op);
    await ctl.cashOut(user, 'key-out-001', op);
    await ctl.confirm(user, T, 'key-conf-01', { code: '482913' });
    await ctl.settle(user, 'key-settle1', { float: '100' });
    await ctl.transfer(user, A, 'key-float-1', { amount: '500', direction: 'distribute' } as never);

    expect(agents.fn('topUp')).toHaveBeenCalledWith(U, true, '20000');
    expect(cash.fn('start')).toHaveBeenNthCalledWith(1, U, 'cash_in', op);
    expect(cash.fn('start')).toHaveBeenNthCalledWith(2, U, 'cash_out', op);
    expect(cash.fn('confirm')).toHaveBeenCalledWith(U, T, '482913');
    expect(cash.fn('settle')).toHaveBeenCalledWith(U, true, { float: '100' });
    expect(agents.fn('transferFloat')).toHaveBeenCalledWith(U, true, A, { amount: '500', direction: 'distribute' });

    expect(id.calls.map((c) => c.scope.route)).toEqual([
      'agents.float.topup',
      'agents.cashin',
      'agents.cashout',
      'agents.cash.confirm',
      'agents.settlement',
      'agents.network.float',
    ]);
    expect(id.calls.every((c) => c.required && c.scope.userId === U)).toBe(true);
    // The path's id is part of what the key promises: the same key for another operation is a different request.
    expect(id.calls[3].body).toEqual({ code: '482913', txId: T });
    expect(id.calls[5].body).toEqual({ amount: '500', direction: 'distribute', subAgentId: A });
  });

  it('passes stepUp false when the session has not stepped up — the service refuses, not the controller', async () => {
    const { ctl, agents, cash } = agentApi();
    await ctl.topUp(plain, 'key-topup-2', { amount: '1' });
    await ctl.settle(plain, 'key-settle2', {});
    await ctl.transfer(plain, A, 'key-float-2', { amount: '1', direction: 'recall' } as never);
    expect(agents.fn('topUp')).toHaveBeenCalledWith(U, false, '1');
    expect(cash.fn('settle')).toHaveBeenCalledWith(U, false, {});
    expect(agents.fn('transferFloat')).toHaveBeenCalledWith(U, false, A, { amount: '1', direction: 'recall' });
  });

  it('wires the counter, the reports and the network', async () => {
    const { ctl, agents, cash, reports } = agentApi();
    await ctl.lookup(user, '@ayesha');
    await ctl.cashOne(user, T);
    await ctl.resend(user, T);
    await ctl.cancel(user, T);
    await ctl.dashboard(user);
    await ctl.commissions(user, '10', 'c1');
    await ctl.customers(user, '5');
    await ctl.reportsSeries(user, '7');
    await ctl.settlement(user, '2026-11-01', '2026-11-13');
    await ctl.transactions(user, 'cash_in,cash_out', 'posted', '20', 'c2');
    await ctl.network(user);
    await ctl.invite(user, { handle: '@bilal' });
    expect(cash.fn('lookup')).toHaveBeenCalledWith(U, '@ayesha');
    for (const m of ['one', 'resend', 'cancel']) expect(cash.fn(m)).toHaveBeenCalledWith(U, T);
    expect(reports.fn('dashboard')).toHaveBeenCalledWith(U);
    expect(reports.fn('commissions')).toHaveBeenCalledWith(U, { limit: '10', cursor: 'c1' });
    expect(reports.fn('customers')).toHaveBeenCalledWith(U, { limit: '5' });
    expect(reports.fn('reports')).toHaveBeenCalledWith(U, { days: '7' });
    expect(reports.fn('settlement')).toHaveBeenCalledWith(U, { from: '2026-11-01', to: '2026-11-13' });
    expect(agents.fn('transactions')).toHaveBeenCalledWith(U, { kind: 'cash_in,cash_out', status: 'posted', limit: '20', cursor: 'c2' });
    expect(agents.fn('network')).toHaveBeenCalledWith(U);
    expect(agents.fn('invite')).toHaveBeenCalledWith(U, '@bilal');
  });

  it('exports CSV as a private attachment', async () => {
    const { ctl, reports } = agentApi();
    reports.fn('exportCsv').mockResolvedValueOnce('kind,amount\r\n');
    const res = sink();
    expect(await ctl.exportCsv(user, res)).toBe('kind,amount\r\n');
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toBe('attachment; filename="agent-transactions.csv"');
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  it('shows a sub-agent’s operations only to their own super-agent', async () => {
    const { ctl, agents } = agentApi();
    agents.fn('network').mockResolvedValue({ data: [{ id: A }] });
    await ctl.subAgentTransactions(user, A, '10', 'c3');
    expect(agents.fn('transactionsOf')).toHaveBeenCalledWith(A, { limit: '10', cursor: 'c3' });
    await expect(ctl.subAgentTransactions(user, D)).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    expect(agents.fn('transactionsOf')).toHaveBeenCalledTimes(1);
  });

  it('refuses a request with no subject before doing anything', async () => {
    const { ctl, agents, cash, id } = agentApi();
    expect(() => ctl.me(undefined)).toThrow(DomainError);
    expect(() => ctl.cashIn(undefined, 'key-in-0002', {} as never)).toThrow(DomainError);
    await expect(ctl.topUp(undefined, 'key-topup-3', { amount: '1' })).rejects.toMatchObject({ code: ErrorCode.UNAUTHENTICATED });
    await expect(ctl.ownDocument(undefined, D, sink())).rejects.toMatchObject({ code: ErrorCode.UNAUTHENTICATED });
    expect(agents.fn('me')).not.toHaveBeenCalled();
    expect(cash.fn('start')).not.toHaveBeenCalled();
    expect(id.calls).toHaveLength(0);
  });
});

describe('AdminAgentsController', () => {
  function api() {
    const agents = fake<AgentsService>();
    const reports = fake<AgentReportsService>();
    return { ctl: new AdminAgentsController(agents.svc, reports.svc), agents, reports };
  }

  it('checks the reviewer, then reads', async () => {
    const { ctl, agents, reports } = api();
    const row = { id: A, ownerUserId: 'someone-else' };
    agents.fn('rowById').mockResolvedValue(row);
    await ctl.list(user, 'pending', 'agent', '25', 'c1');
    await ctl.detail(user, A);
    await ctl.transactions(user, A, 'float_topup', '10', 'c2');
    await ctl.settlement(user, A);
    expect(agents.fn('assertReviewer')).toHaveBeenCalledWith(U, null);
    expect(agents.fn('adminList')).toHaveBeenCalledWith({ status: 'pending', kind: 'agent', limit: '25', cursor: 'c1' });
    expect(agents.fn('adminDetail')).toHaveBeenCalledWith(A);
    expect(agents.fn('transactionsOf')).toHaveBeenCalledWith(A, { kind: 'float_topup', limit: '10', cursor: 'c2' });
    expect(reports.fn('settlementOf')).toHaveBeenCalledWith(row, {});
  });

  it('reads nothing when the caller is not a reviewer', async () => {
    const { ctl, agents } = api();
    agents.fn('assertReviewer').mockRejectedValue(new DomainError(ErrorCode.FORBIDDEN, 'Reviewers only'));
    await expect(ctl.list(user)).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    await expect(ctl.detail(user, A)).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    expect(agents.fn('adminList')).not.toHaveBeenCalled();
    expect(agents.fn('adminDetail')).not.toHaveBeenCalled();
  });

  it('checks the reviewer against the applicant before sending their papers, as an attachment', async () => {
    const { ctl, agents } = api();
    const row = { id: A };
    agents.fn('rowById').mockResolvedValue(row);
    agents.fn('documentFile').mockResolvedValue({ ...FILE, filename: 'cnic.png', contentType: 'image/png' });
    const res = sink();
    expect(await ctl.document(user, A, D, res)).toBeInstanceOf(StreamableFile);
    expect(agents.fn('assertReviewer')).toHaveBeenCalledWith(U, row);
    expect(agents.fn('documentFile')).toHaveBeenCalledWith(A, D);
    expectAttachment(res, 'cnic.png');
  });

  it('decides, suspends and reinstates as the reviewer', async () => {
    const { ctl, agents } = api();
    await ctl.decide(user, A, { decision: 'approve', kind: 'agent' } as never);
    await ctl.suspend(user, A, { note: 'float short' });
    await ctl.reinstate(user, A, { note: 'resolved' });
    expect(agents.fn('decide')).toHaveBeenCalledWith(U, A, { decision: 'approve', kind: 'agent' });
    expect(agents.fn('setSuspended')).toHaveBeenNthCalledWith(1, U, A, true, 'float short');
    expect(agents.fn('setSuspended')).toHaveBeenNthCalledWith(2, U, A, false, 'resolved');
  });
});

// --- Loans ---------------------------------------------------------------------------

describe('LoansController and AdminLoansController', () => {
  it('lends and takes repayment through idempotency, as the borrower', async () => {
    const loans = fake<LoansService>();
    const id = idem();
    const ctl = new LoansController(loans.svc, id.svc);
    await ctl.eligibility(user);
    await ctl.list(user);
    await ctl.one(user, T);
    await ctl.apply(user, 'key-loan-01', { amount: '5000', acceptTerms: true });
    await ctl.repay(user, T, 'key-repay-1', { mode: 'full' });
    expect(loans.fn('eligibility')).toHaveBeenCalledWith(U);
    expect(loans.fn('list')).toHaveBeenCalledWith(U);
    expect(loans.fn('one')).toHaveBeenCalledWith(U, T);
    expect(loans.fn('apply')).toHaveBeenCalledWith(U, { amount: '5000', acceptTerms: true });
    expect(loans.fn('repay')).toHaveBeenCalledWith(U, T, 'full');
    expect(id.calls.map((c) => c.scope.route)).toEqual(['loans.apply', 'loans.repay']);
    expect(id.calls[1].body).toEqual({ mode: 'full', id: T });
    expect(id.calls.every((c) => c.required)).toBe(true);
  });

  it('opens the portfolio to reviewers only, and writes off as the reviewer', async () => {
    const loans = fake<LoansService>();
    const agents = fake<AgentsService>();
    const ctl = new AdminLoansController(loans.svc, agents.svc);
    await ctl.portfolio(user, 'overdue');
    await ctl.scoreConfig(user);
    await ctl.one(user, T);
    await ctl.writeOff(user, T, { note: 'deceased' });
    await ctl.approveWriteOff(user, T);
    await ctl.cancelWriteOff(user, T);
    expect(agents.fn('assertReviewer')).toHaveBeenCalledTimes(6);
    expect(loans.fn('adminApproveWriteOff')).toHaveBeenCalledWith(U, T);
    expect(loans.fn('adminCancelWriteOff')).toHaveBeenCalledWith(U, T);
    expect(loans.fn('portfolio')).toHaveBeenCalledWith({ status: 'overdue' });
    expect(loans.fn('scoreConfig')).toHaveBeenCalled();
    expect(loans.fn('adminOne')).toHaveBeenCalledWith(T);
    expect(loans.fn('adminRequestWriteOff')).toHaveBeenCalledWith(U, T, 'deceased');

    agents.fn('assertReviewer').mockRejectedValueOnce(new DomainError(ErrorCode.FORBIDDEN, 'Reviewers only'));
    await expect(ctl.writeOff(user, T, { note: 'x' })).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    expect(loans.fn('adminRequestWriteOff')).toHaveBeenCalledTimes(1);
  });
});

// --- Rewards ---------------------------------------------------------------------------

describe('the rewards controllers', () => {
  it('serves the hub, the histories and redemption as the signed-in person', async () => {
    const rewards = fake<RewardsService>();
    const id = idem();
    const ctl = new RewardsController(rewards.svc, id.svc);
    await ctl.hub(user);
    await ctl.grants(user, 'cashback', '10', 'c1');
    await ctl.points(user, '10', 'c2');
    await ctl.series(user, '30');
    await ctl.redeem(user, 'key-redeem1', { points: 500 });
    expect(rewards.fn('hub')).toHaveBeenCalledWith(U);
    expect(rewards.fn('grantsOf')).toHaveBeenCalledWith(U, { kind: 'cashback', limit: '10', cursor: 'c1' });
    expect(rewards.fn('pointsHistory')).toHaveBeenCalledWith(U, { limit: '10', cursor: 'c2' });
    expect(rewards.fn('series')).toHaveBeenCalledWith(U, { days: '30' });
    expect(rewards.fn('redeem')).toHaveBeenCalledWith(U, 500);
    expect(id.calls[0]).toMatchObject({ scope: { userId: U, route: 'rewards.redeem' }, required: true });
  });

  it('claims missions, applies referral codes and redeems promo codes', async () => {
    const programs = fake<ProgramsService>();
    const id = idem();
    const missions = new MissionsController(programs.svc, id.svc);
    const referrals = new ReferralsController(programs.svc);
    const promo = new PromoController(programs.svc, id.svc);
    await missions.list(user);
    await missions.claim(user, 'pay_3_bills', 'key-claim-1');
    await referrals.overview(user);
    await referrals.apply(user, { code: 'AYESHA7' });
    await promo.redeem(user, 'key-promo-1', { code: 'WELCOME100' });
    await promo.history(user);
    expect(programs.fn('missions')).toHaveBeenCalledWith(U);
    expect(programs.fn('claim')).toHaveBeenCalledWith(U, 'pay_3_bills');
    expect(programs.fn('overview')).toHaveBeenCalledWith(U);
    expect(programs.fn('apply')).toHaveBeenCalledWith(U, 'AYESHA7');
    expect(programs.fn('redeemPromo')).toHaveBeenCalledWith(U, 'WELCOME100');
    expect(programs.fn('promoHistory')).toHaveBeenCalledWith(U);
    expect(id.calls.map((c) => c.scope.route)).toEqual(['missions.claim', 'promo.redeem']);
    expect(id.calls[0].body).toEqual({ code: 'pay_3_bills' });
  });

  it('runs the campaign manager as the reviewer — the author is the caller, never the body', async () => {
    const campaigns = fake<CampaignsService>();
    const agents = fake<AgentsService>();
    const ctl = new AdminCampaignsController(campaigns.svc, agents.svc);
    const dto = { name: 'Bills 10%', kind: 'cashback' } as never;
    await ctl.list(user, 'active', 'cashback');
    await ctl.detail(user, A);
    await ctl.create(user, dto);
    await ctl.update(user, A, dto);
    for (const m of ['submit', 'approve', 'reject', 'pause', 'resume', 'end'] as const) await ctl[m](user, A);
    expect(campaigns.fn('list')).toHaveBeenCalledWith({ status: 'active', kind: 'cashback' });
    expect(campaigns.fn('detail')).toHaveBeenCalledWith(A);
    expect(campaigns.fn('create')).toHaveBeenCalledWith(U, { name: 'Bills 10%', kind: 'cashback' });
    expect(campaigns.fn('update')).toHaveBeenCalledWith(U, A, { name: 'Bills 10%', kind: 'cashback' });
    for (const m of ['submit', 'approve', 'reject', 'pause', 'resume', 'end']) expect(campaigns.fn(m)).toHaveBeenCalledWith(U, A);
    expect(agents.fn('assertReviewer')).toHaveBeenCalledTimes(10);
    expect(agents.fn('assertReviewer')).toHaveBeenCalledWith(U, null);
  });

  it('runs points and promo-code operations as the reviewer', async () => {
    const campaigns = fake<CampaignsService>();
    const agents = fake<AgentsService>();
    const ctl = new AdminRewardsController(campaigns.svc, agents.svc);
    await ctl.overview(user);
    await ctl.createPromo(user, { code: 'EID500' } as never);
    await ctl.disable(user, A);
    await ctl.enable(user, A);
    expect(campaigns.fn('overview')).toHaveBeenCalled();
    expect(campaigns.fn('createPromo')).toHaveBeenCalledWith(U, { code: 'EID500' });
    expect(campaigns.fn('setPromoStatus')).toHaveBeenNthCalledWith(1, U, A, 'disabled');
    expect(campaigns.fn('setPromoStatus')).toHaveBeenNthCalledWith(2, U, A, 'active');

    agents.fn('assertReviewer').mockRejectedValueOnce(new DomainError(ErrorCode.FORBIDDEN, 'Reviewers only'));
    await expect(ctl.overview(user)).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    expect(campaigns.fn('overview')).toHaveBeenCalledTimes(1);
  });

  it('takes forwarded events only with the internal key', () => {
    const rewards = fake<RewardsService>();
    const ctl = new InternalRewardsController(rewards.svc);
    const event = { id: 'evt-1' };
    expect(() => ctl.ingest(undefined, { topic: 'bill.paid', event })).toThrow(UnauthorizedException);
    expect(() => ctl.ingest('not-the-key', { topic: 'bill.paid', event })).toThrow(UnauthorizedException);
    expect(rewards.fn('ingest')).not.toHaveBeenCalled();
    void ctl.ingest(loadEngagementEnv().INTERNAL_API_KEY, { topic: 'bill.paid', event });
    expect(rewards.fn('ingest')).toHaveBeenCalledWith('bill.paid', event);
  });
});

// --- Statements ------------------------------------------------------------------------

describe('StatementsController', () => {
  function api() {
    const statements = fake<StatementsService>();
    return { ctl: new StatementsController(statements.svc), statements };
  }

  it('makes statements and letters as the signed-in person', async () => {
    const { ctl, statements } = api();
    await ctl.list(user);
    await ctl.generate(user, { asset: 'PKR', month: '2026-10' });
    await ctl.taxSummary(user, { asset: 'PKR', year: '2026' });
    await ctl.proofOfFunds(user, { asset: 'PKR', purpose: 'Visa application' });
    await ctl.verify('PF-2026-0001');
    expect(statements.fn('list')).toHaveBeenCalledWith(U);
    expect(statements.fn('generateMonthly')).toHaveBeenCalledWith(U, { asset: 'PKR', month: '2026-10' });
    expect(statements.fn('taxSummary')).toHaveBeenCalledWith(U, { asset: 'PKR', year: '2026' });
    expect(statements.fn('proofOfFunds')).toHaveBeenCalledWith(U, { asset: 'PKR', purpose: 'Visa application' });
    expect(statements.fn('verify')).toHaveBeenCalledWith('PF-2026-0001');
  });

  it('sends the tax CSV and the PDFs as private attachments', async () => {
    const { ctl, statements } = api();
    statements.fn('taxSummaryCsv').mockResolvedValueOnce({ csv: 'a,b\r\n', fileName: 'tax-2026-PKR.csv' });
    const csvRes = sink();
    expect(await ctl.taxCsv(user, csvRes, 'PKR', '2026')).toBe('a,b\r\n');
    expect(statements.fn('taxSummaryCsv')).toHaveBeenCalledWith(U, { asset: 'PKR', year: '2026' });
    expect(csvRes.headers['content-disposition']).toBe('attachment; filename="tax-2026-PKR.csv"');

    statements.fn('file').mockResolvedValueOnce({ ...FILE, filename: 'statement-2026-10.pdf' });
    const pdfRes = sink();
    expect(await ctl.download(user, T, pdfRes)).toBeInstanceOf(StreamableFile);
    expect(statements.fn('file')).toHaveBeenCalledWith(U, T);
    expectAttachment(pdfRes, 'statement-2026-10.pdf');
    expect(pdfRes.headers['content-type']).toBe('application/pdf');
  });

  it('refuses a download with no subject', async () => {
    const { ctl, statements } = api();
    await expect(ctl.download(undefined, T, sink())).rejects.toMatchObject({ code: ErrorCode.UNAUTHENTICATED });
    expect(statements.fn('file')).not.toHaveBeenCalled();
  });
});

describe('idempotency scopes across the service', () => {
  it('are unique per route, so a key never replays another route’s answer', async () => {
    const seen: string[] = [];
    const record = idem();
    record.svc.run = vi.fn(async (scope: { route: string }, _k: unknown, _b: unknown, work: () => Promise<unknown>) => {
      seen.push(scope.route);
      return work();
    }) as never;
    const a = new AgentsController(fake<AgentsService>().svc, record.svc, fake<CashService>().svc, fake<AgentReportsService>().svc);
    const l = new LoansController(fake<LoansService>().svc, record.svc);
    const r = new RewardsController(fake<RewardsService>().svc, record.svc);
    const m = new MissionsController(fake<ProgramsService>().svc, record.svc);
    const p = new PromoController(fake<ProgramsService>().svc, record.svc);
    const k = 'key-scope-01';
    await a.topUp(user, k, { amount: '1' });
    await a.cashIn(user, k, {} as never);
    await a.cashOut(user, k, {} as never);
    await a.confirm(user, T, k, { code: '1' });
    await a.settle(user, k, {});
    await a.transfer(user, A, k, { amount: '1', direction: 'distribute' } as never);
    await l.apply(user, k, { amount: '1000', acceptTerms: true });
    await l.repay(user, T, k, {});
    await r.redeem(user, k, { points: 500 });
    await m.claim(user, 'x', k);
    await p.redeem(user, k, { code: 'X' });
    expect(seen).toHaveLength(11);
    expect(new Set(seen).size).toBe(11);
  });
});
