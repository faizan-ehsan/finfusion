import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/growth_models.dart';
import '../../core/growth_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../core/payments_repo.dart' show newIdempotencyKey;
import '../../widgets/ui_kit.dart';
import '../grow/grow_charts.dart';
import '../grow/grow_widgets.dart';
import '../money/m04_widgets.dart';
import 'agent_widgets.dart';

/// Agent #3 — float: what the counter holds to serve cash-ins, a top-up from
/// the agent's own wallet (behind a step-up), and every float movement.
class AgentFloatScreen extends ConsumerStatefulWidget {
  const AgentFloatScreen({super.key});
  @override
  ConsumerState<AgentFloatScreen> createState() => _AgentFloatScreenState();
}

class _AgentFloatScreenState extends ConsumerState<AgentFloatScreen> {
  final _amount = TextEditingController();
  bool _busy = false;
  (String, bool)? _msg;
  String? _key;

  @override
  void dispose() {
    _amount.dispose();
    super.dispose();
  }

  Future<void> _topUp(Translator t) async {
    _key ??= newIdempotencyKey('topup');
    setState(() {
      _busy = true;
      _msg = null;
    });
    AgentTx? done;
    final err = await guarded(context, ref, t('g.float.stepUpReason'), () async {
      done = await ref.read(growthRepoProvider).topUp(_amount.text.trim(), idempotencyKey: _key!);
    });
    if (done != null) {
      _key = null;
      _amount.clear();
      _msg = (t(done!.status == 'posted' ? 'g.float.topUpDone' : 'g.float.topUpPending', {'amount': done!.amount}), true);
      ref
        ..invalidate(agentDashboardProvider)
        ..invalidate(agentTxProvider(''))
        ..invalidate(agentMeProvider);
    } else if (err != null) {
      _msg = (err, false);
    }
    if (mounted) setState(() => _busy = false);
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final dash = ref.watch(agentDashboardProvider);
    final moves = ref.watch(agentTxProvider(''));
    return AgentPage(
      title: t('g.float.title'),
      onRefresh: () async => ref
        ..invalidate(agentDashboardProvider)
        ..invalidate(agentTxProvider('')),
      builder: (context, agent) => [
        Text(t('g.float.intro'), style: const TextStyle(fontSize: 13)),
        const SizedBox(height: 12),
        ...asyncList<AgentDashboard>(dash, () => ref.invalidate(agentDashboardProvider), (d) => [
              StatTile(label: t('g.float.card'), value: pkr(d.float), hint: t('g.float.commission', {'amount': d.commission})),
              if (d.lowFloat)
                Padding(padding: const EdgeInsets.only(top: 8), child: Text(t('g.alert.low_float.body'))),
            ]),
        SectionLabel(t('g.float.topUp')),
        Text(t('g.float.topUpHint'), style: const TextStyle(fontSize: 12)),
        const SizedBox(height: 8),
        GlassField(
          key: const Key('float-amount'),
          controller: _amount,
          label: t('g.cash.amount'),
          keyboardType: const TextInputType.numberWithOptions(decimal: true),
          ltr: true,
          onChanged: (_) => setState(() {}),
        ),
        const SizedBox(height: 10),
        GradientButton(
          label: t('g.float.topUpAction'),
          loading: _busy,
          onPressed: isAmount(_amount.text) && agent.status == 'approved' ? () => _topUp(t) : null,
        ),
        if (_msg != null) FormMessage(text: _msg!.$1, ok: _msg!.$2),
        SectionLabel(t('g.float.moves')),
        ...asyncList<List<AgentTx>>(moves, () => ref.invalidate(agentTxProvider('')), (rows) {
          final shown = rows.where((r) => r.kind.startsWith('float') || r.kind == 'settlement').toList();
          return [
            if (shown.isEmpty) Text(t('g.tx.none')),
            for (final r in shown) AgentTxRow(r),
          ];
        }),
      ],
    );
  }
}

/// Agent #6 — every operation at the counter, filtered by kind.
class AgentTransactionsScreen extends ConsumerStatefulWidget {
  const AgentTransactionsScreen({super.key});
  @override
  ConsumerState<AgentTransactionsScreen> createState() => _AgentTransactionsScreenState();
}

class _AgentTransactionsScreenState extends ConsumerState<AgentTransactionsScreen> {
  String _kind = '';
  static const _kinds = ['', 'cash_in', 'cash_out', 'float_topup', 'float_distribute', 'float_recall', 'settlement'];

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final list = ref.watch(agentTxProvider(_kind));
    return AgentPage(
      title: t('g.tx.title'),
      onRefresh: () async => ref.invalidate(agentTxProvider(_kind)),
      builder: (context, agent) => [
        Text(t('g.tx.intro'), style: const TextStyle(fontSize: 13)),
        const SizedBox(height: 10),
        Wrap(spacing: 6, runSpacing: 6, children: [
          for (final k in _kinds)
            ChoiceChip(
              label: Text(k.isEmpty ? t('g.all') : t('g.tx.kind.$k')),
              selected: _kind == k,
              onSelected: (_) => setState(() => _kind = k),
            ),
        ]),
        const SizedBox(height: 10),
        ...asyncList<List<AgentTx>>(list, () => ref.invalidate(agentTxProvider(_kind)), (rows) => [
              if (rows.isEmpty) Text(t('g.tx.none')),
              for (final r in rows) AgentTxRow(r),
            ]),
      ],
    );
  }
}

/// Agent #7 — commissions: the totals, the 30-day projection, and each operation's share.
class AgentCommissionsScreen extends ConsumerWidget {
  const AgentCommissionsScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final c = ref.watch(commissionsProvider);
    return AgentPage(
      title: t('g.comm.title'),
      onRefresh: () async => ref
        ..invalidate(commissionsProvider)
        ..invalidate(agentReportsProvider(30)),
      builder: (context, agent) => [
        Text(t('g.comm.intro'), style: const TextStyle(fontSize: 13)),
        const SizedBox(height: 12),
        ...asyncList<(List<CommissionEntry>, CommissionSummary)>(c, () => ref.invalidate(commissionsProvider), (v) {
          final (rows, s) = v;
          return [
            TwoUp(StatTile(label: t('g.comm.allTime'), value: pkr(s.allTime)), StatTile(label: t('g.comm.last7'), value: pkr(s.last7Days))),
            TwoUp(
              StatTile(label: t('g.comm.projected'), value: pkr(s.projected30Days), hint: t('g.comm.projectedHint')),
              StatTile(
                  label: t('g.comm.split'),
                  value: pkr(s.breakdown.cashOut),
                  hint: t('g.comm.splitHint', {'cashIn': s.breakdown.cashIn, 'network': s.breakdown.network})),
            ),
            const CommissionChart(),
            SectionLabel(t('g.comm.list')),
            if (rows.isEmpty) Text(t('g.comm.none')),
            for (final r in rows)
              LineItem(
                title: t('g.tx.kind.${r.kind}'),
                subtitle: '${r.source == 'own' ? t('g.comm.own') : '${t('g.comm.network')} · ${r.servedBy?.businessName ?? r.servedBy?.agentCode ?? ''}'} · ${shortDate(r.createdAt)}',
                trailing: Text('+${pkr(r.earned)}', style: TextStyle(color: Colors.green.shade600, fontWeight: FontWeight.w700)),
              ),
          ];
        }),
      ],
    );
  }
}

/// Agent #8 — the people this counter has served, names shortened as at the counter.
class AgentCustomersScreen extends ConsumerWidget {
  const AgentCustomersScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final c = ref.watch(agentCustomersProvider);
    return AgentPage(
      title: t('g.cust.title'),
      onRefresh: () async => ref.invalidate(agentCustomersProvider),
      builder: (context, agent) => [
        Text(t('g.cust.intro'), style: const TextStyle(fontSize: 13)),
        const SizedBox(height: 12),
        ...asyncList<List<AgentCustomer>>(c, () => ref.invalidate(agentCustomersProvider), (rows) => [
              if (rows.isEmpty) Text(t('g.cust.none')),
              for (final r in rows)
                LineItem(
                  icon: Icons.person_outline,
                  title: r.customerLabel,
                  subtitle: '${t('g.cust.cashIns')} ${r.cashIns} · ${pkr(r.cashedIn)}  ·  ${t('g.cust.cashOuts')} ${r.cashOuts} · ${pkr(r.cashedOut)}',
                  trailing: Text(shortDate(r.lastServedAt), style: const TextStyle(fontSize: 12)),
                ),
            ]),
      ],
    );
  }
}

/// Agent #9 — settlement (S35): the period, the reconciliation against the
/// ledger, and moving commission (and, optionally, float) to the agent's
/// own wallet behind a step-up.
class AgentSettlementScreen extends ConsumerStatefulWidget {
  const AgentSettlementScreen({super.key});
  @override
  ConsumerState<AgentSettlementScreen> createState() => _AgentSettlementScreenState();
}

class _AgentSettlementScreenState extends ConsumerState<AgentSettlementScreen> {
  final _float = TextEditingController();
  bool _busy = false;
  (String, bool)? _msg;
  String? _key;

  @override
  void dispose() {
    _float.dispose();
    super.dispose();
  }

  Future<void> _settle(Translator t) async {
    _key ??= newIdempotencyKey('settle');
    setState(() {
      _busy = true;
      _msg = null;
    });
    AgentTx? done;
    final err = await guarded(context, ref, t('g.settle.stepUpReason'), () async {
      done = await ref.read(growthRepoProvider).settle(float: _float.text.trim(), idempotencyKey: _key!);
    });
    if (done != null) {
      _key = null;
      _float.clear();
      _msg = (t('g.settle.done', {'amount': done!.amount}), true);
      ref
        ..invalidate(settlementProvider)
        ..invalidate(agentDashboardProvider)
        ..invalidate(agentMeProvider);
    } else if (err != null) {
      _msg = (err, false);
    }
    if (mounted) setState(() => _busy = false);
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final s = ref.watch(settlementProvider);
    return AgentPage(
      title: t('g.settle.title'),
      onRefresh: () async => ref.invalidate(settlementProvider),
      builder: (context, agent) => [
        Text(t('g.settle.intro'), style: const TextStyle(fontSize: 13)),
        const SizedBox(height: 12),
        ...asyncList<SettlementReport>(s, () => ref.invalidate(settlementProvider), (r) {
          final nothing = (double.tryParse(r.settleable.commission) ?? 0) <= 0 && !isAmount(_float.text);
          return [
            LineItem(
              icon: r.reconciliation.matches ? Icons.verified_rounded : Icons.error_outline_rounded,
              title: t(r.reconciliation.matches ? 'g.settle.matches' : 'g.settle.mismatch'),
              subtitle: t('g.settle.reconBody', {
                'float': r.reconciliation.float.ledger,
                'commission': r.reconciliation.commission.ledger,
                'inFlight': r.reconciliation.inFlight,
              }),
            ),
            TwoUp(
              StatTile(
                  label: t('g.settle.commissionDue'),
                  value: pkr(r.settleable.commission),
                  hint: t('g.settle.commissionDueHint', {'own': r.commission.own, 'network': r.commission.network})),
              StatTile(label: t('g.settle.floatHeld'), value: pkr(r.settleable.float)),
            ),
            StatTile(
                label: t('g.settle.since'),
                value: r.period.lastSettlementAt == null ? t('g.settle.never') : shortDate(r.period.lastSettlementAt!)),
            SectionLabel(t('g.settle.activity')),
            LineItem(title: t('g.agent.nav.cashIn'), trailing: Text('${r.activity.cashIn.count} · ${pkr(r.activity.cashIn.amount)}')),
            LineItem(title: t('g.agent.nav.cashOut'), trailing: Text('${r.activity.cashOut.count} · ${pkr(r.activity.cashOut.amount)}')),
            LineItem(title: t('g.settle.fees'), trailing: Text(pkr(r.activity.cashOut.fees))),
            LineItem(title: t('g.tx.kind.float_topup'), trailing: Text(pkr(r.activity.floatTopUps))),
            LineItem(title: t('g.settle.floatReceived'), trailing: Text(pkr(r.activity.floatReceived))),
            LineItem(title: t('g.settle.floatGiven'), trailing: Text(pkr(r.activity.floatGiven))),
            SectionLabel(t('g.settle.now')),
            Text(t('g.settle.nowHint'), style: const TextStyle(fontSize: 12)),
            const SizedBox(height: 8),
            GlassField(
              controller: _float,
              label: t('g.settle.floatToReturn'),
              keyboardType: const TextInputType.numberWithOptions(decimal: true),
              ltr: true,
              onChanged: (_) => setState(() {}),
            ),
            const SizedBox(height: 4),
            Text(t('g.settle.floatToReturnHint', {'max': r.settleable.float}), style: const TextStyle(fontSize: 12)),
            const SizedBox(height: 10),
            GradientButton(
              key: const Key('settle-now'),
              label: t('g.settle.action', {'amount': r.settleable.commission}),
              loading: _busy,
              onPressed: nothing ? null : () => _settle(t),
            ),
            if (_msg != null) FormMessage(text: _msg!.$1, ok: _msg!.$2),
            SectionLabel(t('g.settle.history')),
            if (r.settlements.isEmpty) Text(t('g.settle.none')),
            for (final x in r.settlements)
              LineItem(
                title: shortDate(x.createdAt),
                subtitle: '${t('g.settle.commissionPart')} ${pkr(x.commissionPart)} · ${t('g.settle.floatPart')} ${pkr(x.floatPart)}',
                trailing: StatusChip(x.status),
              ),
          ];
        }),
      ],
    );
  }
}
