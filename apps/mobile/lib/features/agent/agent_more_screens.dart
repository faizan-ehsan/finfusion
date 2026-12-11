import 'package:fl_chart/fl_chart.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:qr_flutter/qr_flutter.dart';

import '../../core/api_client.dart';
import '../../core/growth_models.dart';
import '../../core/growth_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../core/payments_repo.dart' show newIdempotencyKey;
import '../../widgets/ui_kit.dart';
import '../grow/grow_widgets.dart';
import '../money/m04_widgets.dart';
import '../notifications/notifications_screen.dart' show notificationsProvider;
import 'agent_widgets.dart';

/// Agent #10 — a super-agent's network: invite by @tag, and every sub-agent
/// with their float and status.
class AgentNetworkScreen extends ConsumerStatefulWidget {
  const AgentNetworkScreen({super.key});
  @override
  ConsumerState<AgentNetworkScreen> createState() => _AgentNetworkScreenState();
}

class _AgentNetworkScreenState extends ConsumerState<AgentNetworkScreen> {
  final _handle = TextEditingController();
  bool _busy = false;
  (String, bool)? _msg;

  @override
  void dispose() {
    _handle.dispose();
    super.dispose();
  }

  Future<void> _invite(Translator t) async {
    setState(() {
      _busy = true;
      _msg = null;
    });
    try {
      await ref.read(growthRepoProvider).invite(_handle.text.trim());
      _msg = (t('g.net.invited', {'handle': _handle.text.trim()}), true);
      _handle.clear();
      ref.invalidate(networkProvider);
    } catch (e) {
      _msg = (apiErrorMessage(e), false);
    }
    if (mounted) setState(() => _busy = false);
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final net = ref.watch(networkProvider);
    return AgentPage(
      title: t('g.net.title'),
      onRefresh: () async => ref.invalidate(networkProvider),
      builder: (context, agent) {
        if (agent.kind != 'super_agent') return [SectionLabel(t('g.net.superOnly')), Text(t('g.net.superOnlyBody'))];
        return [
          Text(t('g.net.intro'), style: const TextStyle(fontSize: 13)),
          SectionLabel(t('g.net.invite')),
          Text(t('g.net.inviteHint'), style: const TextStyle(fontSize: 12)),
          const SizedBox(height: 8),
          GlassField(controller: _handle, label: t('g.net.handle'), ltr: true, onChanged: (_) => setState(() {})),
          const SizedBox(height: 10),
          GradientButton(label: t('g.net.inviteAction'), loading: _busy, onPressed: _handle.text.trim().length >= 2 ? () => _invite(t) : null),
          if (_msg != null) FormMessage(text: _msg!.$1, ok: _msg!.$2),
          ...asyncList<List<AgentAccount>>(net, () => ref.invalidate(networkProvider), (rows) => [
                SectionLabel(t('g.net.subAgents', {'count': rows.length})),
                if (rows.isEmpty) Text(t('g.net.none')),
                for (final a in rows)
                  LineItem(
                    icon: Icons.storefront_outlined,
                    title: a.businessName ?? t('g.agent.untitled'),
                    subtitle: '${a.agentCode}${a.balances != null ? ' · ${pkr(a.balances!.float)}' : ''}',
                    trailing: StatusChip(a.status),
                    onTap: a.status == 'approved' ? () => context.go('/agent/network/float?sub=${a.id}') : null,
                  ),
              ]),
        ];
      },
    );
  }
}

/// Agent #11 — float out to a sub-agent (S32) or called back (S33), behind a step-up.
class AgentNetworkFloatScreen extends ConsumerStatefulWidget {
  const AgentNetworkFloatScreen({super.key, this.subAgentId});
  final String? subAgentId;
  @override
  ConsumerState<AgentNetworkFloatScreen> createState() => _AgentNetworkFloatScreenState();
}

class _AgentNetworkFloatScreenState extends ConsumerState<AgentNetworkFloatScreen> {
  final _amount = TextEditingController();
  String? _sub;
  String _direction = 'distribute';
  bool _busy = false;
  (String, bool)? _msg;
  String? _key;

  @override
  void initState() {
    super.initState();
    _sub = widget.subAgentId;
  }

  @override
  void dispose() {
    _amount.dispose();
    super.dispose();
  }

  Future<void> _move(Translator t) async {
    _key ??= newIdempotencyKey('float');
    setState(() {
      _busy = true;
      _msg = null;
    });
    AgentTx? done;
    final err = await guarded(context, ref, t('g.netf.stepUpReason'), () async {
      done = await ref
          .read(growthRepoProvider)
          .transferFloat(_sub!, amount: _amount.text.trim(), direction: _direction, idempotencyKey: _key!);
    });
    if (done != null) {
      _key = null;
      _amount.clear();
      _msg = (t('g.netf.done', {'amount': done!.amount}), true);
      ref
        ..invalidate(networkProvider)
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
    final net = ref.watch(networkProvider);
    return AgentPage(
      title: t('g.netf.title'),
      onRefresh: () async => ref.invalidate(networkProvider),
      builder: (context, agent) {
        if (agent.kind != 'super_agent') return [SectionLabel(t('g.net.superOnly')), Text(t('g.net.superOnlyBody'))];
        return [
          Text(t('g.netf.intro'), style: const TextStyle(fontSize: 13)),
          const SizedBox(height: 12),
          ...asyncList<List<AgentAccount>>(net, () => ref.invalidate(networkProvider), (rows) {
            final approved = rows.where((a) => a.status == 'approved').toList();
            if (approved.isEmpty) return [SectionLabel(t('g.netf.noneTitle')), Text(t('g.netf.noneBody'))];
            _sub ??= approved.first.id;
            final chosen = approved.where((a) => a.id == _sub).firstOrNull;
            return [
              Text(t('g.netf.formHint', {'float': agent.balances?.float ?? '0.00'}), style: const TextStyle(fontSize: 12)),
              const SizedBox(height: 8),
              DropdownButtonFormField<String>(
                initialValue: chosen?.id ?? approved.first.id,
                decoration: InputDecoration(labelText: t('g.netf.subAgent')),
                items: [
                  for (final a in approved) DropdownMenuItem(value: a.id, child: Text('${a.businessName ?? a.agentCode} · ${a.agentCode}')),
                ],
                onChanged: (v) => setState(() => _sub = v),
              ),
              const SizedBox(height: 10),
              SegmentedButton<String>(
                segments: [
                  ButtonSegment(value: 'distribute', label: Text(t('g.netf.distribute')), icon: const Icon(Icons.north_east_rounded)),
                  ButtonSegment(value: 'recall', label: Text(t('g.netf.recall')), icon: const Icon(Icons.south_west_rounded)),
                ],
                selected: {_direction},
                onSelectionChanged: (v) => setState(() => _direction = v.first),
              ),
              const SizedBox(height: 10),
              GlassField(
                controller: _amount,
                label: t('g.cash.amount'),
                keyboardType: const TextInputType.numberWithOptions(decimal: true),
                ltr: true,
                onChanged: (_) => setState(() {}),
              ),
              if (chosen?.balances != null)
                Padding(
                  padding: const EdgeInsets.only(top: 4),
                  child: Text(t('g.netf.subFloat', {'float': chosen!.balances!.float}), style: const TextStyle(fontSize: 12)),
                ),
              const SizedBox(height: 10),
              GradientButton(
                label: t(_direction == 'distribute' ? 'g.netf.distributeAction' : 'g.netf.recallAction'),
                loading: _busy,
                onPressed: isAmount(_amount.text) && _sub != null ? () => _move(t) : null,
              ),
              if (_msg != null) FormMessage(text: _msg!.$1, ok: _msg!.$2),
            ];
          }),
        ];
      },
    );
  }
}

/// Agent #12 — the counter by day: cash in and out, operations, commission.
class AgentReportsScreen extends ConsumerStatefulWidget {
  const AgentReportsScreen({super.key});
  @override
  ConsumerState<AgentReportsScreen> createState() => _AgentReportsScreenState();
}

class _AgentReportsScreenState extends ConsumerState<AgentReportsScreen> {
  int _days = 30;

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final r = ref.watch(agentReportsProvider(_days));
    return AgentPage(
      title: t('g.rep.title'),
      onRefresh: () async => ref.invalidate(agentReportsProvider(_days)),
      builder: (context, agent) => [
        Text(t('g.rep.intro'), style: const TextStyle(fontSize: 13)),
        const SizedBox(height: 10),
        SegmentedButton<int>(
          segments: [for (final d in const [7, 30, 90]) ButtonSegment(value: d, label: Text(t('g.rep.days', {'days': d})))],
          selected: {_days},
          onSelectionChanged: (v) => setState(() => _days = v.first),
        ),
        const SizedBox(height: 12),
        ...asyncList<AgentReports>(r, () => ref.invalidate(agentReportsProvider(_days)), (rep) {
          final maxY = rep.series.fold<double>(
              0, (m, d) => [m, double.tryParse(d.cashIn) ?? 0, double.tryParse(d.cashOut) ?? 0].reduce((a, b) => a > b ? a : b));
          return [
            TwoUp(StatTile(label: t('g.agent.nav.cashIn'), value: pkr(rep.totals.cashIn)),
                StatTile(label: t('g.agent.nav.cashOut'), value: pkr(rep.totals.cashOut))),
            TwoUp(StatTile(label: t('g.rep.operations'), value: '${rep.totals.operations}'),
                StatTile(label: t('g.agent.nav.commissions'), value: pkr(rep.totals.commission))),
            SectionLabel('${t('g.rep.cashInChart')} · ${t('g.rep.cashOutChart')}'),
            Semantics(
              label: '${t('g.rep.cashInChart')}: ${pkr(rep.totals.cashIn)}. ${t('g.rep.cashOutChart')}: ${pkr(rep.totals.cashOut)}.',
              child: SizedBox(
                height: 200,
                child: BarChart(
                  BarChartData(
                    maxY: maxY <= 0 ? 1 : maxY * 1.15,
                    gridData: const FlGridData(show: false),
                    borderData: FlBorderData(show: false),
                    titlesData: const FlTitlesData(show: false),
                    barGroups: [
                      for (var i = 0; i < rep.series.length; i++)
                        BarChartGroupData(x: i, barRods: [
                          BarChartRodData(toY: double.tryParse(rep.series[i].cashIn) ?? 0, color: Colors.green.shade600, width: 4),
                          BarChartRodData(toY: double.tryParse(rep.series[i].cashOut) ?? 0, color: Theme.of(context).colorScheme.primary, width: 4),
                        ]),
                    ],
                  ),
                ),
              ),
            ),
          ];
        }),
      ],
    );
  }
}

/// Agent #13 — the counter's identity: the agent code and the QR customers scan.
class AgentProfileScreen extends ConsumerWidget {
  const AgentProfileScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    return AgentPage(
      title: t('g.prof.title'),
      builder: (context, a) => [
        Text(t('g.prof.intro'), style: const TextStyle(fontSize: 13)),
        const SizedBox(height: 12),
        Center(
          child: Semantics(
            label: t('g.prof.qrLabel', {'code': a.agentCode}),
            child: Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(color: Colors.white, borderRadius: BorderRadius.circular(16)),
              child: QrImageView(data: a.qrPayload, size: 200, backgroundColor: Colors.white),
            ),
          ),
        ),
        const SizedBox(height: 10),
        Center(child: Text(a.agentCode, textDirection: TextDirection.ltr, style: const TextStyle(fontSize: 24, fontWeight: FontWeight.w800, letterSpacing: 3))),
        Center(
          child: TextButton.icon(
            onPressed: () => Clipboard.setData(ClipboardData(text: a.agentCode)),
            icon: const Icon(Icons.copy_rounded, size: 18),
            label: Text(t('g.prof.copyCode')),
          ),
        ),
        Text(t('g.prof.qrHint'), textAlign: TextAlign.center, style: const TextStyle(fontSize: 12)),
        SectionLabel(t('g.prof.shop')),
        LineItem(title: t('g.onboard.businessName'), trailing: Text(a.businessName ?? '—')),
        LineItem(title: t('g.onboard.kind'), trailing: Text(t('g.kind.${a.kind ?? a.requestedKind}'))),
        LineItem(title: t('g.onboard.address'), subtitle: a.shopAddress ?? '—'),
        LineItem(title: t('g.onboard.city'), trailing: Text(a.city ?? '—')),
        LineItem(title: t('g.onboard.phone'), trailing: Text(a.phone ?? '—', textDirection: TextDirection.ltr)),
        LineItem(
          title: t('g.prof.network'),
          trailing: Text(a.parent == null ? t('g.prof.independent') : (a.parent!.businessName ?? a.parent!.agentCode)),
        ),
        if (a.kind == 'super_agent') LineItem(title: t('g.prof.subAgents'), trailing: Text('${a.subAgentCount}')),
        if (a.decidedAt != null) LineItem(title: t('g.prof.approved'), trailing: Text(shortDate(a.decidedAt!))),
        const SizedBox(height: 8),
        Text(t('g.prof.changeHint'), style: const TextStyle(fontSize: 12)),
        // Agent #13 "bank/payout": where settled money lands.
        SectionLabel(t('g.prof.payout')),
        Text(t('g.prof.payoutBody'), style: const TextStyle(fontSize: 13)),
        TextButton(onPressed: () => context.go('/agent/settlement'), child: Text(t('g.prof.payoutAction'))),
      ],
    );
  }
}

/// Agent #14 — security at the counter: the account's own protections, and the counter's rules.
class AgentSecurityScreen extends ConsumerWidget {
  const AgentSecurityScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    return AgentPage(
      title: t('g.sec.title'),
      builder: (context, a) => [
        Text(t('g.sec.intro'), style: const TextStyle(fontSize: 13)),
        const SizedBox(height: 12),
        LineItem(
          icon: Icons.key_rounded,
          title: t('g.sec.account'),
          subtitle: t('g.sec.accountHint'),
          trailing: const Icon(Icons.chevron_right_rounded),
          onTap: () => context.go('/2fa'),
        ),
        LineItem(
          icon: Icons.fingerprint,
          title: t('g.sec.devices'),
          subtitle: t('g.sec.devicesHint'),
          trailing: const Icon(Icons.chevron_right_rounded),
          onTap: () => context.go('/biometric'),
        ),
        SectionLabel(t('g.sec.rules')),
        for (final k in const ['g.sec.rule1', 'g.sec.rule2', 'g.sec.rule3', 'g.sec.rule4', 'g.sec.rule5'])
          LineItem(icon: Icons.verified_user_outlined, title: t(k)),
        SectionLabel(t('g.sec.fraud')),
        Text(t('g.sec.fraudBody')),
      ],
    );
  }
}

/// Agent #15 — the counter's alerts: approval, float moves, settlements —
/// the owner's inbox entries that carry this agent's id.
class AgentNotificationsScreen extends ConsumerWidget {
  const AgentNotificationsScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final inbox = ref.watch(notificationsProvider);
    return AgentPage(
      title: t('g.notif.title'),
      onRefresh: () async => ref.invalidate(notificationsProvider),
      builder: (context, a) => [
        Text(t('g.notif.intro'), style: const TextStyle(fontSize: 13)),
        const SizedBox(height: 12),
        ...inbox.when(
          loading: () => [const Center(child: CircularProgressIndicator())],
          error: (e, _) => [LoadFailed(message: apiErrorMessage(e), onRetry: () => ref.invalidate(notificationsProvider))],
          data: (rows) {
            final mine = rows
                .where((n) => n.data['agentId'] == a.id || n.data['subAgentId'] == a.id || (n.data['agentCode'] == a.agentCode && n.data['customerUserId'] == null))
                .toList();
            if (mine.isEmpty) return [EmptyState(icon: Icons.notifications_none_rounded, title: t('g.notif.none'), body: t('g.notif.noneHint'))];
            return [
              for (final n in mine)
                LineItem(
                  icon: n.read ? Icons.notifications_none_rounded : Icons.notifications_active_rounded,
                  title: n.title,
                  subtitle: '${n.body}\n${shortDate(n.createdAt)}',
                ),
            ];
          },
        ),
      ],
    );
  }
}

/// Agent #16 — help, in plain words.
class AgentHelpScreen extends ConsumerWidget {
  const AgentHelpScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    const faq = ['cashin', 'cashout', 'fees', 'code', 'limits', 'float', 'settle', 'network'];
    return AgentPage(
      title: t('g.help.title'),
      builder: (context, a) => [
        Text(t('g.help.intro'), style: const TextStyle(fontSize: 13)),
        const SizedBox(height: 8),
        for (final k in faq)
          ExpansionTile(
            tilePadding: EdgeInsets.zero,
            title: Text(t('g.help.$k.q'), style: const TextStyle(fontWeight: FontWeight.w600)),
            children: [Padding(padding: const EdgeInsets.only(bottom: 12), child: Text(t('g.help.$k.a')))],
          ),
        SectionLabel(t('g.help.contact')),
        Text(t('g.help.contactBody')),
        TextButton(onPressed: () => context.go('/disputes'), child: Text(t('g.help.disputes'))),
      ],
    );
  }
}
