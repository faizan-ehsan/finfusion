import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/m04_repo.dart';
import '../../core/payments_models.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';

/// `/savings` — pockets with rings, plus the round-up rule (mobile screen 41).
///
/// ## The total is summed here, in minor units, from strings
///
/// There is no `GET /savings/total`, and there should not be: a total is a view
/// concern. But summing `double.parse(balance)` across pockets is how a savings
/// screen ends up 0.01 short of the sum of its own rows — visible, unexplainable
/// and corrosive. `_total` adds the balances as scaled integers via `BigInt`, so
/// the header is the exact sum of what is under it.
///
/// Mixed assets are not summed at all. Two pockets in different currencies have
/// no total without a rate, and inventing one on the client is worse than
/// showing per-asset lines.
class SavingsScreen extends ConsumerStatefulWidget {
  const SavingsScreen({super.key});

  @override
  ConsumerState<SavingsScreen> createState() => _SavingsScreenState();
}

class _SavingsScreenState extends ConsumerState<SavingsScreen> {
  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final pockets = ref.watch(pocketsProvider);
    final rules = ref.watch(savingsRulesProvider);

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/home')),
        title: Text(t('savings.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      floatingActionButton: FloatingActionButton.extended(
        onPressed: () => context.go('/savings/new'),
        icon: const Icon(Icons.add_rounded),
        label: Text(t('savings.newPocket')),
      ),
      body: AuroraBackground(
        intensity: 0.7,
        child: SafeArea(
          child: pockets.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(
              child: Padding(padding: const EdgeInsets.all(24), child: ErrorBanner(apiErrorMessage(e))),
            ),
            data: (rows) {
              if (rows.isEmpty) {
                return Center(
                  child: Padding(
                    padding: const EdgeInsets.all(32),
                    child: Column(mainAxisSize: MainAxisSize.min, children: [
                      Icon(Icons.savings_rounded, size: 44, color: muted),
                      const SizedBox(height: 14),
                      Text(t('savings.noPockets'),
                          style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
                      const SizedBox(height: 6),
                      Text(t('savings.noPocketsBody'),
                          textAlign: TextAlign.center,
                          style: TextStyle(fontSize: 13, color: muted)),
                      const SizedBox(height: 18),
                      GradientButton(
                        label: t('savings.createFirst'),
                        icon: Icons.add_rounded,
                        onPressed: () => context.go('/savings/new'),
                      ),
                    ]),
                  ),
                );
              }

              final totals = _totals(rows);
              final roundUp = _roundUpRule(rules.valueOrNull);

              return RefreshIndicator(
                onRefresh: () async {
                  ref
                    ..invalidate(pocketsProvider)
                    ..invalidate(savingsRulesProvider);
                },
                child: ListView(
                  padding: const EdgeInsets.fromLTRB(20, 8, 20, 96),
                  physics: const AlwaysScrollableScrollPhysics(),
                  children: [
                    FadeInColumn(children: [
                      GlassCard(
                        child: Column(children: [
                          Text(t('savings.totalSaved'),
                              style: TextStyle(
                                  fontSize: 10,
                                  letterSpacing: 1.1,
                                  fontWeight: FontWeight.w700,
                                  color: muted)),
                          const SizedBox(height: 10),
                          for (final entry in totals.entries)
                            Padding(
                              padding: const EdgeInsets.symmetric(vertical: 2),
                              child: Directionality(
                                textDirection: TextDirection.ltr,
                                child: Text(
                                  money(entry.value, asset: entry.key),
                                  style: const TextStyle(
                                    fontSize: 28,
                                    fontWeight: FontWeight.w800,
                                    fontFeatures: [FontFeature.tabularFigures()],
                                  ),
                                ),
                              ),
                            ),
                          const SizedBox(height: 4),
                          Text(
                            '${rows.length} ${t('savings.pockets').toLowerCase()}',
                            style: TextStyle(fontSize: 12, color: muted),
                          ),
                        ]),
                      ),
                      const SizedBox(height: 18),

                      // The round-up rule lives here rather than in Settings
                      // because it is a *savings* behaviour and this is where
                      // someone thinks about saving. Burying an automatic
                      // money-moving rule two menus away is how people forget
                      // they turned it on.
                      _RoundUpCard(rule: roundUp, pockets: rows, t: t),
                      const SizedBox(height: 18),

                      Row(children: [
                        Expanded(
                          child: Text(t('savings.pockets').toUpperCase(),
                              style: TextStyle(
                                  fontSize: 10,
                                  letterSpacing: 1.1,
                                  fontWeight: FontWeight.w700,
                                  color: muted)),
                        ),
                        // Off by default; the list's job is the pockets in use.
                        // A closed pocket is history somebody occasionally wants.
                        Text(t('savings.showClosed'),
                            style: TextStyle(fontSize: 11, color: muted)),
                        Switch(
                          value: ref.watch(showClosedPocketsProvider),
                          onChanged: (v) =>
                              ref.read(showClosedPocketsProvider.notifier).state = v,
                        ),
                      ]),
                      const SizedBox(height: 8),
                      for (final p in rows)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 10),
                          child: PocketCard(
                            pocket: p,
                            t: t,
                            onTap: () => context.go('/savings/${p.id}'),
                          ),
                        ),
                    ]),
                  ],
                ),
              );
            },
          ),
        ),
      ),
    );
  }
}

/// Balances summed per asset, exactly.
///
/// The balances are decimal strings at the asset's own scale. They are converted
/// to `BigInt` minor units by removing the point, added, and converted back —
/// no `double` touches the value at any point (ADR-006).
Map<String, String> _totals(List<Pocket> pockets) {
  final sums = <String, BigInt>{};
  final scales = <String, int>{};

  for (final p in pockets) {
    if (p.status == 'closed') continue;
    final dot = p.balance.indexOf('.');
    final scale = dot == -1 ? 0 : p.balance.length - dot - 1;
    final digits = p.balance.replaceAll('.', '').replaceAll('-', '');
    final value = BigInt.tryParse(digits);
    if (value == null) continue;

    final known = scales[p.asset];
    if (known == null) {
      scales[p.asset] = scale;
      sums[p.asset] = p.balance.startsWith('-') ? -value : value;
      continue;
    }
    // Two rows of the same asset must share a scale — the service formats them
    // from one `toMajor(minor, scale)` call. If they somehow differ, skip rather
    // than add numbers that mean different things.
    if (known != scale) continue;
    sums[p.asset] = sums[p.asset]! + (p.balance.startsWith('-') ? -value : value);
  }

  return {
    for (final entry in sums.entries)
      entry.key: moneyMinorRaw(entry.value.toString(), scales[entry.key]!),
  };
}

/// Minor units back to a plain decimal string, ungrouped — `money()` groups it.
String moneyMinorRaw(String minor, int scale) {
  final negative = minor.startsWith('-');
  final raw = negative ? minor.substring(1) : minor;
  if (scale == 0) return '${negative ? '-' : ''}$raw';
  final padded = raw.padLeft(scale + 1, '0');
  final cut = padded.length - scale;
  return '${negative ? '-' : ''}${padded.substring(0, cut)}.${padded.substring(cut)}';
}

/// The round-up rule, if one is set.
///
/// Rules come back as raw maps — the service has no exported view interface for
/// them, so there is nothing for the generator to derive from and inventing a
/// Dart class here would be the hand-written type `m04_repo.dart` exists to
/// avoid. Reads are defensive for the same reason.
Map<String, dynamic>? _roundUpRule(List<Map<String, dynamic>>? rules) {
  if (rules == null) return null;
  for (final r in rules) {
    // `round_up`, from the `savings_rule_kind` enum — not `roundup`. Written
    // the other way first, which matched nothing and rendered the toggle
    // permanently off for a user who had it on.
    if (r['kind'] == 'round_up') return r;
  }
  return null;
}

class _RoundUpCard extends ConsumerWidget {
  const _RoundUpCard({required this.rule, required this.pockets, required this.t});
  final Map<String, dynamic>? rule;
  final List<Pocket> pockets;
  final Translator t;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final enabled = rule != null && rule!['enabled'] == true;
    final roundTo = rule?['roundTo']?.toString() ?? '100';
    final pocketId = rule?['pocketId']?.toString();

    String pocketName() {
      for (final p in pockets) {
        if (p.id == pocketId) return p.name;
      }
      return t('savings.pockets');
    }

    return GlassCard(
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          Icon(Icons.auto_awesome_rounded,
              size: 18, color: Theme.of(context).colorScheme.primary),
          const SizedBox(width: 8),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(t('savings.roundUp'), style: const TextStyle(fontWeight: FontWeight.w700)),
              Text(
                enabled
                    ? t('savings.roundUpOn', {'amount': money(roundTo)})
                    : t('savings.roundUpOff'),
                style: TextStyle(fontSize: 12, color: muted),
              ),
            ]),
          ),
          Switch(
            value: enabled,
            // Disabled until there is somewhere to round *into*. A toggle that
            // turns on and then silently does nothing is worse than a toggle
            // that visibly cannot be turned on yet.
            onChanged: pockets.isEmpty
                ? null
                : (v) async {
                    final target = pocketId ??
                        pockets.firstWhere((p) => p.kind != 'term', orElse: () => pockets.first).id;
                    await ref.read(m04RepoProvider).setSavingsRule(
                          pocketId: target,
                          kind: 'round_up',
                          enabled: v,
                          roundTo: roundTo,
                        );
                    ref.invalidate(savingsRulesProvider);
                  },
          ),
        ]),
        if (enabled) ...[
          const SizedBox(height: 8),
          Text(
            t('savings.roundUpBody', {'amount': money(roundTo), 'pocket': pocketName()}),
            style: TextStyle(fontSize: 12, color: muted),
          ),
        ],
      ]),
    );
  }
}
