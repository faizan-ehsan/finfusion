import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/growth_models.dart';
import '../../core/growth_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../widgets/ui_kit.dart';
import '../grow/grow_widgets.dart';
import 'agent_widgets.dart';

/// Agent #2 — the day at a glance: float, today's cash-in and cash-out,
/// commission, alerts, and the latest operations.
class AgentHomeScreen extends ConsumerWidget {
  const AgentHomeScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final dash = ref.watch(agentDashboardProvider);
    return AgentPage(
      title: t('g.dash.title'),
      onRefresh: () async => ref.invalidate(agentDashboardProvider),
      builder: (context, agent) => asyncList<AgentDashboard>(dash, () => ref.invalidate(agentDashboardProvider), (d) => [
            GlassCard(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(t('g.float.card')),
                Text(pkr(d.float), style: const TextStyle(fontSize: 30, fontWeight: FontWeight.w800)),
                Text(t('g.float.commission', {'amount': d.commission}), style: const TextStyle(fontSize: 12)),
                const SizedBox(height: 12),
                Row(children: [
                  Expanded(
                    child: GradientButton(
                        key: const Key('agent-cash-in'),
                        label: t('g.agent.nav.cashIn'),
                        icon: Icons.south_rounded,
                        onPressed: () => context.go('/agent/cash-in')),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: GradientButton(
                        key: const Key('agent-cash-out'),
                        label: t('g.agent.nav.cashOut'),
                        icon: Icons.north_rounded,
                        onPressed: () => context.go('/agent/cash-out')),
                  ),
                ]),
              ]),
            ),
            for (final a in d.alerts)
              Padding(
                padding: const EdgeInsets.only(top: 10),
                child: LineItem(
                  icon: Icons.warning_amber_rounded,
                  title: t('g.alert.${a.kind}'),
                  subtitle: t('g.alert.${a.kind}.body'),
                  onTap: a.kind == 'low_float' ? () => context.go('/agent/float') : null,
                ),
              ),
            const SizedBox(height: 10),
            TwoUp(
              StatTile(label: t('g.dash.cashInToday'), value: pkr(d.today.cashIn.amount), hint: t('g.dash.ops', {'count': d.today.cashIn.count})),
              StatTile(label: t('g.dash.cashOutToday'), value: pkr(d.today.cashOut.amount), hint: t('g.dash.ops', {'count': d.today.cashOut.count})),
            ),
            TwoUp(
              StatTile(label: t('g.dash.commissionToday'), value: pkr(d.today.commission)),
              StatTile(label: t('g.dash.kind'), value: t('g.kind.${agent.kind ?? 'agent'}'), hint: d.agentCode),
            ),
            SectionLabel(t('g.dash.recent')),
            if (d.recent.isEmpty) Text(t('g.tx.none')),
            for (final r in d.recent) AgentTxRow(r),
            if (d.recent.isNotEmpty)
              TextButton(onPressed: () => context.go('/agent/transactions'), child: Text(t('g.seeAll'))),
          ]),
    );
  }
}
