import 'package:fl_chart/fl_chart.dart';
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

/// `/insights` — category donut, cashflow, budgets, recategorise (screen 15).
///
/// ## Four tabs because they answer four different questions
///
/// "Where did it go" (donut), "am I ahead or behind" (cashflow), "am I inside my
/// limits" (budgets), "did you get anything wrong" (review). Stacking all four
/// on one scroll makes a screen nobody reaches the bottom of; tabs make each one
/// a complete answer.
///
/// ## The review queue is the categoriser's apology, not a chore
///
/// `?review=true` returns only rows the categoriser scored below its confidence
/// threshold. Asking somebody to check nine hundred confident classifications is
/// asking them to check none — so this shows the handful that are genuinely
/// uncertain, and says why they are there.
class InsightsScreen extends ConsumerStatefulWidget {
  const InsightsScreen({super.key});

  @override
  ConsumerState<InsightsScreen> createState() => _InsightsScreenState();
}

class _InsightsScreenState extends ConsumerState<InsightsScreen>
    with SingleTickerProviderStateMixin {
  late final TabController _tabs = TabController(length: 4, vsync: this);

  @override
  void dispose() {
    _tabs.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/home')),
        title: Text(t('insights.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
        bottom: TabBar(
          controller: _tabs,
          isScrollable: true,
          tabAlignment: TabAlignment.start,
          tabs: [
            Tab(text: t('insights.spending')),
            Tab(text: t('insights.cashflow')),
            Tab(text: t('insights.budgets')),
            Tab(text: t('insights.review')),
          ],
        ),
      ),
      body: AuroraBackground(
        intensity: 0.7,
        child: SafeArea(
          child: TabBarView(
            controller: _tabs,
            children: const [_SpendTab(), _CashflowTab(), _BudgetsTab(), _ReviewTab()],
          ),
        ),
      ),
    );
  }
}

// --- Spending -----------------------------------------------------------------

class _SpendTab extends ConsumerWidget {
  const _SpendTab();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final spend = ref.watch(spendProvider);
    final urdu = ref.watch(localeProvider).languageCode == 'ur';

    return spend.when(
      loading: () => const Center(child: CircularProgressIndicator()),
      error: (e, _) => LoadFailed(
        message: apiErrorMessage(e),
        onRetry: () => ref.invalidate(spendProvider),
      ),
      data: (s) {
        if (s.categories.isEmpty) {
          return EmptyState(
            icon: Icons.donut_large_rounded,
            title: t('insights.noSpend'),
            body: t('insights.noSpendBody'),
          );
        }

        return RefreshIndicator(
          onRefresh: () async => ref.invalidate(spendProvider),
          child: ListView(
            padding: const EdgeInsets.fromLTRB(20, 16, 20, 32),
            physics: const AlwaysScrollableScrollPhysics(),
            children: [
              FadeInColumn(children: [
                Text(
                  t('insights.totalSpent', {'from': shortDate(s.from), 'to': shortDate(s.to)})
                      .toUpperCase(),
                  textAlign: TextAlign.center,
                  style: TextStyle(
                      fontSize: 10, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted),
                ),
                const SizedBox(height: 6),
                Directionality(
                  textDirection: TextDirection.ltr,
                  child: Text(
                    money(s.total, asset: s.currency),
                    textAlign: TextAlign.center,
                    style: const TextStyle(
                      fontSize: 30,
                      fontWeight: FontWeight.w800,
                      fontFeatures: [FontFeature.tabularFigures()],
                    ),
                  ),
                ),
                const SizedBox(height: 20),

                SizedBox(
                  height: 200,
                  child: PieChart(
                    PieChartData(
                      sectionsSpace: 2,
                      centerSpaceRadius: 56,
                      sections: [
                        for (var i = 0; i < s.categories.length; i++)
                          PieChartSectionData(
                            // `share` is already a rounded percentage from the
                            // server. Recomputing it from the totals here would
                            // give a donut whose slices disagree with the
                            // numbers printed underneath them.
                            value: s.categories[i].share.toDouble(),
                            color: _sliceColour(context, i),
                            radius: 30,
                            showTitle: false,
                          ),
                      ],
                    ),
                  ),
                ),
                const SizedBox(height: 20),

                for (var i = 0; i < s.categories.length; i++)
                  _CategoryRow(
                    category: s.categories[i],
                    colour: _sliceColour(context, i),
                    currency: s.currency,
                    urdu: urdu,
                  ),

                if (s.merchants.isNotEmpty) ...[
                  const SizedBox(height: 22),
                  _Heading(t('insights.topMerchants'), muted),
                  for (final m in s.merchants)
                    Padding(
                      padding: const EdgeInsets.symmetric(vertical: 6),
                      child: Row(children: [
                        Expanded(
                          child: Text(m.name,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600)),
                        ),
                        Text('${m.count}×', style: TextStyle(fontSize: 11, color: muted)),
                        const SizedBox(width: 10),
                        Directionality(
                          textDirection: TextDirection.ltr,
                          child: Text(money(m.total, asset: s.currency),
                              style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700)),
                        ),
                      ]),
                    ),
                ],

                // Transfers between the user's own accounts and savings deposits
                // are movements, not spending — and a total that quietly folded
                // them in would make every month look catastrophic. Naming them
                // is more honest than dropping them silently.
                if (s.excluded.isNotEmpty) ...[
                  const SizedBox(height: 22),
                  _Heading(t('insights.excluded'), muted),
                  Text(t('insights.excludedBody'),
                      style: TextStyle(fontSize: 12, color: muted)),
                  const SizedBox(height: 8),
                  for (final e in s.excluded)
                    Padding(
                      padding: const EdgeInsets.symmetric(vertical: 4),
                      child: Row(children: [
                        Expanded(child: Text(e.label, style: const TextStyle(fontSize: 13))),
                        Directionality(
                          textDirection: TextDirection.ltr,
                          child: Text(money(e.total, asset: s.currency),
                              style: TextStyle(fontSize: 13, color: muted)),
                        ),
                      ]),
                    ),
                ],
              ]),
            ],
          ),
        );
      },
    );
  }
}

class _CategoryRow extends StatelessWidget {
  const _CategoryRow({
    required this.category,
    required this.colour,
    required this.currency,
    required this.urdu,
  });
  final Categories category;
  final Color colour;
  final String currency;
  final bool urdu;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.65);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 6),
      child: Row(children: [
        Container(
          width: 10,
          height: 10,
          decoration: BoxDecoration(color: colour, shape: BoxShape.circle),
        ),
        const SizedBox(width: 10),
        Expanded(
          child: Text(
            // The service ships both labels. Picking with the locale means the
            // categories are translated even though the rest of this screen's
            // chrome comes from the dictionaries — the names are data, not copy.
            urdu ? category.labelUr : category.label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600),
          ),
        ),
        Text('${category.share}%', style: TextStyle(fontSize: 11, color: muted)),
        const SizedBox(width: 10),
        Directionality(
          textDirection: TextDirection.ltr,
          child: Text(
            money(category.total, asset: currency),
            style: const TextStyle(
              fontSize: 13,
              fontWeight: FontWeight.w700,
              fontFeatures: [FontFeature.tabularFigures()],
            ),
          ),
        ),
      ]),
    );
  }
}

// --- Cashflow -----------------------------------------------------------------

class _CashflowTab extends ConsumerWidget {
  const _CashflowTab();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final cashflow = ref.watch(cashflowProvider);

    return cashflow.when(
      loading: () => const Center(child: CircularProgressIndicator()),
      error: (e, _) => LoadFailed(
        message: apiErrorMessage(e),
        onRetry: () => ref.invalidate(cashflowProvider),
      ),
      data: (months) {
        if (months.isEmpty) {
          return EmptyState(
            icon: Icons.bar_chart_rounded,
            title: t('insights.noCashflow'),
            body: t('insights.noCashflowBody'),
          );
        }

        // Bars are drawn from doubles because a chart axis is geometry, not
        // money. Every *printed* figure below comes from the server's decimal
        // strings untouched, so nothing a user reads has been through a float.
        final maxValue = months.fold<double>(0, (m, r) {
          final inflow = double.tryParse(r.inflow) ?? 0;
          final out = double.tryParse(r.out) ?? 0;
          return [m, inflow, out].reduce((a, b) => a > b ? a : b);
        });

        return RefreshIndicator(
          onRefresh: () async => ref.invalidate(cashflowProvider),
          child: ListView(
            padding: const EdgeInsets.fromLTRB(20, 16, 20, 32),
            physics: const AlwaysScrollableScrollPhysics(),
            children: [
              FadeInColumn(children: [
                SizedBox(
                  height: 220,
                  child: BarChart(
                    BarChartData(
                      maxY: maxValue <= 0 ? 1 : maxValue * 1.15,
                      gridData: const FlGridData(show: false),
                      borderData: FlBorderData(show: false),
                      titlesData: FlTitlesData(
                        topTitles: const AxisTitles(sideTitles: SideTitles(showTitles: false)),
                        rightTitles: const AxisTitles(sideTitles: SideTitles(showTitles: false)),
                        leftTitles: const AxisTitles(sideTitles: SideTitles(showTitles: false)),
                        bottomTitles: AxisTitles(
                          sideTitles: SideTitles(
                            showTitles: true,
                            getTitlesWidget: (value, _) {
                              final i = value.toInt();
                              if (i < 0 || i >= months.length) return const SizedBox.shrink();
                              return Padding(
                                padding: const EdgeInsets.only(top: 6),
                                child: Text(
                                  // `2026-03` → `03`. The year is constant
                                  // across six months and the axis is 40 px
                                  // wide, so it is the part worth dropping.
                                  months[i].month.split('-').last,
                                  style: TextStyle(fontSize: 10, color: muted),
                                ),
                              );
                            },
                          ),
                        ),
                      ),
                      barGroups: [
                        for (var i = 0; i < months.length; i++)
                          BarChartGroupData(x: i, barRods: [
                            BarChartRodData(
                              toY: double.tryParse(months[i].inflow) ?? 0,
                              color: Colors.green.shade600,
                              width: 9,
                              borderRadius: BorderRadius.circular(3),
                            ),
                            BarChartRodData(
                              toY: double.tryParse(months[i].out) ?? 0,
                              color: Theme.of(context).colorScheme.error,
                              width: 9,
                              borderRadius: BorderRadius.circular(3),
                            ),
                          ]),
                      ],
                    ),
                  ),
                ),
                const SizedBox(height: 12),
                Row(mainAxisAlignment: MainAxisAlignment.center, children: [
                  _LegendDot(colour: Colors.green.shade600, label: t('insights.moneyIn')),
                  const SizedBox(width: 18),
                  _LegendDot(
                      colour: Theme.of(context).colorScheme.error, label: t('insights.moneyOut')),
                ]),
                const SizedBox(height: 20),

                for (final m in months.reversed) _MonthRow(month: m, t: t),
              ]),
            ],
          ),
        );
      },
    );
  }
}

class _MonthRow extends StatelessWidget {
  const _MonthRow({required this.month, required this.t});
  final CashflowMonth month;
  final Translator t;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.65);
    // `net` is signed by the server (`signedMajor`), so the sign here is read,
    // never derived — a month where you spent more than you earned is the month
    // a person most wants to see, and deriving it from a subtraction on the
    // client is how it ends up positive.
    final negative = month.net.startsWith('-') || month.net.startsWith('−');

    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 8),
      child: Row(children: [
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(month.month,
                style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 13)),
            Directionality(
              textDirection: TextDirection.ltr,
              child: Text(
                '${t('insights.moneyIn')} ${money(month.inflow)} · '
                '${t('insights.moneyOut')} ${money(month.out)}',
                style: TextStyle(fontSize: 11, color: muted),
              ),
            ),
          ]),
        ),
        Column(crossAxisAlignment: CrossAxisAlignment.end, children: [
          Text(t('insights.net'), style: TextStyle(fontSize: 10, color: muted)),
          Directionality(
            textDirection: TextDirection.ltr,
            child: Text(
              money(month.net),
              style: TextStyle(
                fontSize: 15,
                fontWeight: FontWeight.w800,
                color: negative ? Theme.of(context).colorScheme.error : Colors.green.shade700,
                fontFeatures: const [FontFeature.tabularFigures()],
              ),
            ),
          ),
        ]),
      ]),
    );
  }
}

// --- Budgets ------------------------------------------------------------------

class _BudgetsTab extends ConsumerWidget {
  const _BudgetsTab();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final budgets = ref.watch(budgetsProvider);
    final categories = ref.watch(spendCategoriesProvider);

    return budgets.when(
      loading: () => const Center(child: CircularProgressIndicator()),
      error: (e, _) => LoadFailed(
        message: apiErrorMessage(e),
        onRetry: () => ref.invalidate(budgetsProvider),
      ),
      data: (rows) => RefreshIndicator(
        onRefresh: () async => ref.invalidate(budgetsProvider),
        child: ListView(
          padding: const EdgeInsets.fromLTRB(20, 16, 20, 32),
          physics: const AlwaysScrollableScrollPhysics(),
          children: [
            FadeInColumn(children: [
              if (rows.isEmpty)
                EmptyState(
                  icon: Icons.pie_chart_outline_rounded,
                  title: t('insights.noBudgets'),
                  body: t('insights.noBudgetsBody'),
                )
              else
                for (final b in rows)
                  _BudgetCard(
                    budget: b,
                    t: t,
                    onEdit: () => _budgetSheet(context, ref, t,
                        categories: categories.valueOrNull ?? const [], existing: b),
                    onRemove: () async {
                      await ref.read(m04RepoProvider).removeBudget(b.id);
                      ref.invalidate(budgetsProvider);
                    },
                  ),
              const SizedBox(height: 18),
              OutlinedButton.icon(
                onPressed: () => _budgetSheet(context, ref, t,
                    categories: categories.valueOrNull ?? const []),
                icon: const Icon(Icons.add_rounded),
                label: Text(t('insights.setBudget')),
                style: OutlinedButton.styleFrom(minimumSize: const Size.fromHeight(48)),
              ),
              const SizedBox(height: 10),
              Text(t('insights.noBudgetsBody'),
                  textAlign: TextAlign.center, style: TextStyle(fontSize: 11, color: muted)),
            ]),
          ],
        ),
      ),
    );
  }

  Future<void> _budgetSheet(
    BuildContext context,
    WidgetRef ref,
    Translator t, {
    required List<SpendCategory> categories,
    Budget? existing,
  }) async {
    final amount = TextEditingController(text: existing?.amount ?? '');
    // Only spending categories can be budgeted: capping "Salary" is not a thing
    // anybody means to do, and offering it makes the picker twice as long.
    final options = categories.where((c) => c.isSpending).toList();
    var slug = existing?.category ?? (options.isEmpty ? null : options.first.slug);
    final urdu = ref.read(localeProvider).languageCode == 'ur';

    final saved = await showModalBottomSheet<bool>(
      context: context,
      isScrollControlled: true,
      builder: (c) => StatefulBuilder(
        builder: (c, setSheet) => Padding(
          padding: EdgeInsets.fromLTRB(20, 20, 20, MediaQuery.of(c).viewInsets.bottom + 20),
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            Text(existing == null ? t('insights.setBudget') : t('insights.editBudget'),
                style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w800)),
            const SizedBox(height: 16),
            DropdownButtonFormField<String>(
              initialValue: slug,
              isExpanded: true,
              decoration: const InputDecoration(border: OutlineInputBorder()),
              // Changing the category of an existing budget would create a
              // second one rather than move the first, so it is fixed on edit.
              onChanged: existing != null ? null : (v) => setSheet(() => slug = v),
              items: [
                for (final o in options)
                  DropdownMenuItem(value: o.slug, child: Text(urdu ? o.labelUr : o.label)),
              ],
            ),
            const SizedBox(height: 14),
            GlassField(
              controller: amount,
              label: t('insights.budgetFor', {
                'category': options
                        .where((o) => o.slug == slug)
                        .map((o) => urdu ? o.labelUr : o.label)
                        .firstOrNull ??
                    '—',
              }),
              icon: Icons.payments_rounded,
              keyboardType: const TextInputType.numberWithOptions(decimal: true),
              ltr: true,
            ),
            const SizedBox(height: 16),
            GradientButton(
              label: t('action.save'),
              onPressed: () async {
                final value = amount.text.trim();
                if (slug == null || value.isEmpty || (double.tryParse(value) ?? 0) <= 0) return;
                await ref
                    .read(m04RepoProvider)
                    .setBudget(category: slug!, asset: existing?.asset ?? 'USD', amount: value);
                if (c.mounted) Navigator.pop(c, true);
              },
            ),
            const SizedBox(height: 8),
            TextButton(onPressed: () => Navigator.pop(c), child: Text(t('action.cancel'))),
          ]),
        ),
      ),
    );

    amount.dispose();
    if (saved == true) ref.invalidate(budgetsProvider);
  }
}

class _BudgetCard extends StatelessWidget {
  const _BudgetCard({
    required this.budget,
    required this.t,
    required this.onEdit,
    required this.onRemove,
  });
  final Budget budget;
  final Translator t;
  final VoidCallback onEdit;
  final VoidCallback onRemove;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.65);
    final error = Theme.of(context).colorScheme.error;
    final over = budget.overBudget;
    final tone = over
        ? error
        : budget.usedPercent >= 80
            ? Colors.orange.shade700
            : Theme.of(context).colorScheme.primary;

    return Card(
      elevation: 0,
      margin: const EdgeInsets.only(bottom: 12),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: tone.withValues(alpha: 0.25)),
      ),
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            Expanded(
              child: Text(budget.category,
                  style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 14)),
            ),
            IconButton(
              iconSize: 18,
              color: muted,
              icon: const Icon(Icons.edit_rounded),
              onPressed: onEdit,
            ),
            IconButton(
              iconSize: 18,
              color: muted,
              tooltip: t('insights.removeBudget'),
              icon: const Icon(Icons.delete_outline_rounded),
              onPressed: onRemove,
            ),
          ]),
          const SizedBox(height: 4),
          ClipRRect(
            borderRadius: BorderRadius.circular(999),
            child: LinearProgressIndicator(
              // Capped at 1 for the *bar*; the number below is not capped, so
              // 140% still reads as 140%.
              value: (budget.usedPercent / 100).clamp(0, 1).toDouble(),
              minHeight: 8,
              backgroundColor: tone.withValues(alpha: 0.14),
              valueColor: AlwaysStoppedAnimation(tone),
            ),
          ),
          const SizedBox(height: 8),
          Row(children: [
            Expanded(
              child: Directionality(
                textDirection: TextDirection.ltr,
                child: Text(
                  t('insights.budgetOf', {
                    'spent': money(budget.spent, asset: budget.asset),
                    'amount': money(budget.amount, asset: budget.asset),
                  }),
                  style: TextStyle(fontSize: 12, color: muted),
                ),
              ),
            ),
            Directionality(
              textDirection: TextDirection.ltr,
              child: Text(
                over
                    // `remaining` is signed, so an over-budget category returns
                    // a negative. Stripping the sign and changing the word is
                    // clearer than "−240.00 left".
                    ? t('insights.budgetOver', {
                        'amount': money(budget.remaining.replaceFirst(RegExp(r'^[-−]'), ''),
                            asset: budget.asset),
                      })
                    : t('insights.budgetLeft', {
                        'amount': money(budget.remaining, asset: budget.asset),
                      }),
                style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: tone),
              ),
            ),
          ]),
        ]),
      ),
    );
  }
}

// --- Review -------------------------------------------------------------------

class _ReviewTab extends ConsumerWidget {
  const _ReviewTab();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final queue = ref.watch(reviewQueueProvider);
    final categories = ref.watch(spendCategoriesProvider);

    return queue.when(
      loading: () => const Center(child: CircularProgressIndicator()),
      error: (e, _) => LoadFailed(
        message: apiErrorMessage(e),
        onRetry: () => ref.invalidate(reviewQueueProvider),
      ),
      data: (rows) {
        if (rows.isEmpty) {
          return EmptyState(
            icon: Icons.verified_rounded,
            title: t('insights.noReview'),
            body: t('insights.noReviewBody'),
          );
        }
        return RefreshIndicator(
          onRefresh: () async => ref.invalidate(reviewQueueProvider),
          child: ListView(
            padding: const EdgeInsets.fromLTRB(20, 16, 20, 32),
            physics: const AlwaysScrollableScrollPhysics(),
            children: [
              FadeInColumn(children: [
                _Heading(t('insights.reviewQueue'), muted),
                Text(t('insights.reviewBody'), style: TextStyle(fontSize: 12, color: muted)),
                const SizedBox(height: 14),
                for (final tx in rows)
                  _ReviewRow(
                    tx: tx,
                    t: t,
                    categories: categories.valueOrNull ?? const [],
                  ),
              ]),
            ],
          ),
        );
      },
    );
  }
}

class _ReviewRow extends ConsumerWidget {
  const _ReviewRow({required this.tx, required this.t, required this.categories});
  final CategorisedTx tx;
  final Translator t;
  final List<SpendCategory> categories;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.65);
    final urdu = ref.watch(localeProvider).languageCode == 'ur';

    String label(String slug) {
      for (final c in categories) {
        if (c.slug == slug) return urdu ? c.labelUr : c.label;
      }
      return slug;
    }

    return Card(
      elevation: 0,
      margin: const EdgeInsets.only(bottom: 10),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(14),
        side: BorderSide(color: Theme.of(context).colorScheme.primary.withValues(alpha: 0.12)),
      ),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 6),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(tx.counterparty ?? tx.kind,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 13)),
                Text(
                  '${shortDate(tx.occurredAt)} · '
                  '${t('insights.confidence', {'percent': tx.confidence})}',
                  style: TextStyle(fontSize: 11, color: muted),
                ),
              ]),
            ),
            Directionality(
              textDirection: TextDirection.ltr,
              child: Text(
                // `amountMinor` — the one M04 field that is *not* already in
                // major units. Formatted at the row's own asset scale rather
                // than divided by 100, which would render ¥1,000 as ¥10.00.
                '${tx.direction == 'out' ? '−' : '+'}'
                '${moneyMinor(tx.amountMinor, scale: scaleFor(tx.asset), asset: tx.asset)}',
                style: TextStyle(
                  fontWeight: FontWeight.w700,
                  fontSize: 14,
                  color: tx.direction == 'in' ? Colors.green.shade700 : null,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
            ),
          ]),
          if (tx.reason != null)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(tx.reason!, style: TextStyle(fontSize: 11, color: muted)),
            ),
          const SizedBox(height: 4),
          Row(children: [
            Chip(
              label: Text(label(tx.category), style: const TextStyle(fontSize: 11)),
              visualDensity: VisualDensity.compact,
              padding: EdgeInsets.zero,
            ),
            const Spacer(),
            TextButton(
              onPressed: () => _pick(context, ref, label),
              child: Text(t('insights.recategorise'), style: const TextStyle(fontSize: 12)),
            ),
          ]),
        ]),
      ),
    );
  }

  Future<void> _pick(BuildContext context, WidgetRef ref, String Function(String) label) async {
    final chosen = await showModalBottomSheet<String>(
      context: context,
      isScrollControlled: true,
      builder: (c) => SafeArea(
        child: ListView(
          shrinkWrap: true,
          children: [
            for (final category in categories)
              ListTile(
                title: Text(label(category.slug)),
                selected: category.slug == tx.category,
                onTap: () => Navigator.pop(c, category.slug),
              ),
          ],
        ),
      ),
    );
    if (chosen == null || chosen == tx.category) return;

    await ref
        .read(m04RepoProvider)
        .recategorise(kind: tx.kind, id: tx.id, category: chosen);
    ref
      ..invalidate(reviewQueueProvider)
      // Recategorising changes the donut and the budgets it feeds, so both go
      // stale the moment this succeeds.
      ..invalidate(spendProvider)
      ..invalidate(budgetsProvider);

    if (context.mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(t('insights.recategorised', {'category': label(chosen)}))),
      );
    }
  }
}

// --- Shared -------------------------------------------------------------------

/// Ten slice colours, generated from the theme's own hue.
///
/// A hard-coded palette would clash in one of the two themes; sweeping the hue
/// wheel from the primary keeps the donut in the app's colour family in both,
/// and stays distinguishable past the four or five slices a fixed list manages.
Color _sliceColour(BuildContext context, int index) {
  final base = HSLColor.fromColor(Theme.of(context).colorScheme.primary);
  final dark = Theme.of(context).brightness == Brightness.dark;
  return base
      .withHue((base.hue + index * 37) % 360)
      .withSaturation(dark ? 0.62 : 0.70)
      .withLightness(dark ? 0.62 : 0.52)
      .toColor();
}

class _Heading extends StatelessWidget {
  const _Heading(this.text, this.muted);
  final String text;
  final Color? muted;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: Text(text.toUpperCase(),
            style: TextStyle(
                fontSize: 10, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted)),
      );
}

class _LegendDot extends StatelessWidget {
  const _LegendDot({required this.colour, required this.label});
  final Color colour;
  final String label;

  @override
  Widget build(BuildContext context) => Row(mainAxisSize: MainAxisSize.min, children: [
        Container(
          width: 9,
          height: 9,
          decoration: BoxDecoration(color: colour, shape: BoxShape.circle),
        ),
        const SizedBox(width: 6),
        Text(label, style: const TextStyle(fontSize: 12)),
      ]);
}
