import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/api_client.dart';
import '../../core/growth_models.dart';
import '../../core/growth_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../core/payments_repo.dart' show newIdempotencyKey;
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';
import 'grow_charts.dart';
import 'grow_widgets.dart';

/// Screen 45 — missions: what to do, how far along, the streak, and the
/// reward to claim once it is done.
class MissionsScreen extends ConsumerStatefulWidget {
  const MissionsScreen({super.key});
  @override
  ConsumerState<MissionsScreen> createState() => _MissionsScreenState();
}

class _MissionsScreenState extends ConsumerState<MissionsScreen> {
  String? _busy;
  final Map<String, (String, bool)> _msg = {};
  final Map<String, String> _keys = {};

  Future<void> _claim(Translator t, Mission m) async {
    final key = _keys.putIfAbsent('${m.code}:${m.periodKey}', () => newIdempotencyKey('claim'));
    setState(() => _busy = m.code);
    try {
      await ref.read(growthRepoProvider).claim(m.code, idempotencyKey: key);
      _msg[m.code] = (t('g.ms.claimed'), true);
      ref
        ..invalidate(missionsProvider)
        ..invalidate(rewardsHubProvider);
    } catch (e) {
      _msg[m.code] = (apiErrorMessage(e), false);
    }
    if (mounted) setState(() => _busy = null);
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final list = ref.watch(missionsProvider);
    // M07 §3: mission progress "live" — read again every 20 seconds while open.
    return PeriodicRefresh(
      refresh: () => ref.invalidate(missionsProvider),
      every: const Duration(seconds: 20),
      child: GrowPage(
      title: t('g.ms.title'),
      back: '/rewards',
      intro: t('g.ms.intro'),
      onRefresh: () async => ref.invalidate(missionsProvider),
      children: asyncList<List<Mission>>(list, () => ref.invalidate(missionsProvider), (rows) => [
            if (rows.isEmpty) EmptyState(icon: Icons.emoji_events_outlined, title: t('g.ms.none'), body: t('g.ms.noneHint')),
            for (final m in rows)
              Padding(
                padding: const EdgeInsets.only(bottom: 10),
                child: GlassCard(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Row(children: [
                      Icon(m.claimed ? Icons.check_circle_rounded : Icons.emoji_events_outlined,
                          color: m.claimed ? Colors.green.shade600 : null),
                      const SizedBox(width: 8),
                      Expanded(child: Text(m.title, style: const TextStyle(fontWeight: FontWeight.w700))),
                      Text(
                        m.reward.kind == 'points'
                            ? t('g.ms.rewardPoints', {'points': m.reward.points ?? 0})
                            : t('g.ms.rewardCash', {'amount': m.reward.amount ?? '0.00'}),
                        style: const TextStyle(fontWeight: FontWeight.w700),
                      ),
                    ]),
                    const SizedBox(height: 4),
                    Text(m.description, style: const TextStyle(fontSize: 13)),
                    const SizedBox(height: 10),
                    ProgressLine(
                        value: m.progress.toDouble(),
                        max: m.target.toDouble(),
                        label: t('g.ms.progress', {'progress': m.progress, 'target': m.target})),
                    const SizedBox(height: 6),
                    Text(
                      '${t('g.ms.progress', {'progress': m.progress > m.target ? m.target : m.progress, 'target': m.target})} · ${t('g.ms.metric.${m.metric}')}',
                      style: const TextStyle(fontSize: 12),
                    ),
                    if (m.streak > 0) Text(t('g.ms.streak', {'weeks': m.streak}), style: TextStyle(fontSize: 12, color: Colors.orange.shade700)),
                    if (m.resetsAt != null) Text('${t('g.ms.resets')} ${shortDate(m.resetsAt!)}', style: const TextStyle(fontSize: 12)),
                    if (m.claimable) ...[
                      const SizedBox(height: 10),
                      GradientButton(label: t('g.ms.claim'), loading: _busy == m.code, onPressed: () => _claim(t, m)),
                    ],
                    if (m.claimed) Padding(padding: const EdgeInsets.only(top: 8), child: Text(t('g.ms.done'))),
                    if (_msg[m.code] != null) FormMessage(text: _msg[m.code]!.$1, ok: _msg[m.code]!.$2),
                  ]),
                ),
              ),
          ]),
    ),
    );
  }
}
