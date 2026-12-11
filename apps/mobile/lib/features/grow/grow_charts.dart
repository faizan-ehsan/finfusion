import 'dart:async';

import 'package:fl_chart/fl_chart.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/growth_models.dart';
import '../../core/growth_repo.dart';
import '../../core/i18n/i18n.dart';
import 'grow_widgets.dart';

/// The two charts M07 §2 names — "commissions over time, rewards earned" —
/// for the phone (Phase 7 audit), and the refresh that keeps rewards and
/// missions "live" (M07 §3) while a screen is open.

/// A day-by-day bar chart. Read out whole by a screen reader through
/// [summary]: a chart nobody can hear is not on the page for them.
class DayBars extends StatelessWidget {
  const DayBars({super.key, required this.values, required this.summary, this.height = 160});

  final List<double> values;
  final String summary;
  final double height;

  @override
  Widget build(BuildContext context) {
    final maxY = values.fold<double>(0, (m, v) => v > m ? v : m);
    return Semantics(
      label: summary,
      child: ExcludeSemantics(
        child: SizedBox(
          height: height,
          child: BarChart(
            BarChartData(
              maxY: maxY <= 0 ? 1 : maxY * 1.15,
              gridData: const FlGridData(show: false),
              borderData: FlBorderData(show: false),
              titlesData: const FlTitlesData(show: false),
              barGroups: [
                for (var i = 0; i < values.length; i++)
                  BarChartGroupData(x: i, barRods: [
                    BarChartRodData(toY: values[i], color: Theme.of(context).colorScheme.primary, width: 5),
                  ]),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// Mobile #44 — what cashback, referrals, promo codes and missions paid, day by day.
class RewardsChart extends ConsumerWidget {
  const RewardsChart({super.key, this.days = 30});
  final int days;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final s = ref.watch(rewardsSeriesProvider(days));
    return s.maybeWhen(
      data: (RewardsSeries r) => Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        SectionLabel(t('g.rw.chart')),
        Text(t('g.rw.chartHint', {'days': r.days, 'total': r.totals.earned, 'points': r.totals.points}),
            style: const TextStyle(fontSize: 12)),
        const SizedBox(height: 8),
        DayBars(
          key: const Key('rewards-chart'),
          values: [for (final d in r.series) double.tryParse(d.total) ?? 0],
          summary: '${t('g.rw.chart')}: ${t('g.rw.chartHint', {'days': r.days, 'total': r.totals.earned, 'points': r.totals.points})}',
        ),
      ]),
      orElse: () => const SizedBox.shrink(),
    );
  }
}

/// Agent #7 — commission earned, day by day, over the last 30 days.
class CommissionChart extends ConsumerWidget {
  const CommissionChart({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final r = ref.watch(agentReportsProvider(30));
    return r.maybeWhen(
      data: (AgentReports rep) => Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        SectionLabel(t('g.comm.chart')),
        DayBars(
          key: const Key('commission-chart'),
          values: [for (final d in rep.series) double.tryParse(d.commission) ?? 0],
          summary: '${t('g.comm.chart')}: ${pkr(rep.totals.commission)}',
        ),
      ]),
      orElse: () => const SizedBox.shrink(),
    );
  }
}

/// Re-reads [refresh] every [every] while it is on screen — the phone's
/// counterpart to the web's `refetchInterval`, so a cashback that lands or a
/// mission that moves shows up without a pull.
class PeriodicRefresh extends StatefulWidget {
  const PeriodicRefresh({super.key, required this.refresh, this.every = const Duration(seconds: 30), required this.child});
  final VoidCallback refresh;
  final Duration every;
  final Widget child;

  @override
  State<PeriodicRefresh> createState() => _PeriodicRefreshState();
}

class _PeriodicRefreshState extends State<PeriodicRefresh> {
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    _timer = Timer.periodic(widget.every, (_) => widget.refresh());
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => widget.child;
}
