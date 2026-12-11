import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/m04_repo.dart';
import '../../core/payments_models.dart';
import '../../core/payments_models.dart' as models;
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';
import '../pay/pay_widgets.dart';

/// `/bills` — the biller directory (mobile screen 29).
///
/// ## Saved comes first, and it is not a tab
///
/// Somebody paying a bill has almost always paid that same bill before. The
/// directory is for the first time; Saved is for every time after. Putting Saved
/// behind a tab optimises the screen for the rare visit and taxes the common
/// one, so saved references sit at the top of the same scroll and the full
/// directory follows underneath.
///
/// ## Search filters both, categories filter one
///
/// A category chip narrows the directory only — filtering saved references by
/// category would hide a bill somebody is looking straight at. Search narrows
/// both, because search is what you reach for when you *know* what you want and
/// cannot see it.
class BillsScreen extends ConsumerStatefulWidget {
  const BillsScreen({super.key});

  @override
  ConsumerState<BillsScreen> createState() => _BillsScreenState();
}

class _BillsScreenState extends ConsumerState<BillsScreen> {
  final _search = TextEditingController();
  String? _category;

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final billers = ref.watch(billersProvider);
    final saved = ref.watch(savedBillersProvider);
    final history = ref.watch(billHistoryProvider);
    final query = _search.text.trim().toLowerCase();

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/pay')),
        title: Text(t('bills.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.7,
        child: SafeArea(
          child: billers.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(
              child: Padding(
                padding: const EdgeInsets.all(24),
                child: ErrorBanner(apiErrorMessage(e)),
              ),
            ),
            data: (rows) {
              final categories = <String>{for (final b in rows) b.category}.toList()..sort();
              final filtered = rows.where((b) {
                if (_category != null && b.category != _category) return false;
                if (query.isEmpty) return true;
                return b.name.toLowerCase().contains(query) ||
                    categoryLabel(t, b.category).toLowerCase().contains(query);
              }).toList();

              final savedRows = saved.valueOrNull ?? const <SavedBiller>[];
              final savedFiltered = query.isEmpty
                  ? savedRows
                  : savedRows
                      .where((s) =>
                          s.billerName.toLowerCase().contains(query) ||
                          (s.nickname ?? '').toLowerCase().contains(query) ||
                          s.reference.contains(query))
                      .toList();

              return RefreshIndicator(
                onRefresh: () async {
                  ref
                    ..invalidate(billersProvider)
                    ..invalidate(savedBillersProvider)
                    ..invalidate(billHistoryProvider);
                },
                child: ListView(
                  padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
                  physics: const AlwaysScrollableScrollPhysics(),
                  children: [
                    FadeInColumn(children: [
                      GlassField(
                        controller: _search,
                        label: t('bills.searchHint'),
                        icon: Icons.search_rounded,
                        onChanged: (_) => setState(() {}),
                      ),
                      const SizedBox(height: 16),

                      if (savedFiltered.isNotEmpty) ...[
                        _Heading(t('bills.saved'), muted),
                        for (final s in savedFiltered)
                          _SavedRow(
                            saved: s,
                            onTap: () => context.go(
                              '/bills/pay?biller=${s.billerId}&reference=${Uri.encodeComponent(s.reference)}',
                            ),
                            onForget: () => _confirmForget(context, t, s),
                          ),
                        const SizedBox(height: 18),
                      ] else if (query.isEmpty && saved.hasValue) ...[
                        _Heading(t('bills.saved'), muted),
                        GlassCard(
                          child: Column(children: [
                            Text(t('bills.noSaved'),
                                style: const TextStyle(fontWeight: FontWeight.w700)),
                            const SizedBox(height: 4),
                            Text(t('bills.noSavedBody'),
                                textAlign: TextAlign.center,
                                style: TextStyle(fontSize: 12, color: muted)),
                          ]),
                        ),
                        const SizedBox(height: 18),
                      ],

                      _Heading(t('bills.allBillers'), muted),
                      SizedBox(
                        height: 38,
                        child: ListView(
                          scrollDirection: Axis.horizontal,
                          children: [
                            _CategoryChip(
                              label: t('bills.categoryAll'),
                              selected: _category == null,
                              onTap: () => setState(() => _category = null),
                            ),
                            for (final c in categories)
                              _CategoryChip(
                                label: categoryLabel(t, c),
                                selected: _category == c,
                                onTap: () => setState(
                                  () => _category = _category == c ? null : c,
                                ),
                              ),
                          ],
                        ),
                      ),
                      const SizedBox(height: 12),

                      if (filtered.isEmpty)
                        EmptyState(
                          icon: Icons.search_off_rounded,
                          title: t('bills.noResults', {'query': _search.text.trim()}),
                          body: t('bills.noResultsBody'),
                        )
                      else
                        for (final b in filtered)
                          _BillerRow(
                            biller: b,
                            onTap: () => context.go('/bills/pay?biller=${b.id}'),
                          ),

                      const SizedBox(height: 22),
                      _Heading(t('bills.history'), muted),
                      history.when(
                        loading: () => const Center(
                          child: Padding(
                            padding: EdgeInsets.all(16),
                            child: SizedBox(
                              width: 20,
                              height: 20,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            ),
                          ),
                        ),
                        // A failed *history* does not take the directory down
                        // with it — the primary job of this screen is still
                        // doable, so the secondary list says so quietly.
                        error: (e, _) => LoadFailed(
                          message: apiErrorMessage(e),
                          onRetry: () => ref.invalidate(billHistoryProvider),
                        ),
                        data: (bills) => bills.isEmpty
                            ? EmptyState(
                                icon: Icons.receipt_long_rounded,
                                title: t('bills.noHistory'),
                                body: t('bills.noHistoryBody'),
                              )
                            : Column(
                                children: [
                                  for (final b in bills.take(8)) _HistoryRow(bill: b),
                                ],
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

  Future<void> _confirmForget(BuildContext context, Translator t, SavedBiller s) async {
    final name = s.nickname?.isNotEmpty == true ? s.nickname! : s.billerName;
    final ok = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text(t('bills.forget')),
        content: Text(t('bills.forgetBody', {'name': name})),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: Text(t('action.cancel'))),
          TextButton(
            onPressed: () => Navigator.pop(c, true),
            style: TextButton.styleFrom(foregroundColor: Theme.of(c).colorScheme.error),
            child: Text(t('bills.forgetConfirm')),
          ),
        ],
      ),
    );
    if (ok != true) return;
    await ref.read(m04RepoProvider).forgetBiller(s.id);
    ref.invalidate(savedBillersProvider);
  }
}

/// A category slug as a label.
///
/// Falls back to the **slug itself** rather than to a generic "Other". A tenth
/// category added to the service shows up as `charity` — ugly, obviously
/// missing, and fixed in one line. "Other" would look deliberate and could sit
/// there for a year.
String categoryLabel(Translator t, String slug) {
  final key = 'billerCategory.$slug';
  final label = t(key);
  return label == key ? slug : label;
}

class _Heading extends StatelessWidget {
  const _Heading(this.text, this.muted);
  final String text;
  final Color? muted;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: Text(
          text.toUpperCase(),
          style: TextStyle(
              fontSize: 10, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted),
        ),
      );
}

class _CategoryChip extends StatelessWidget {
  const _CategoryChip({required this.label, required this.selected, required this.onTap});
  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final primary = Theme.of(context).colorScheme.primary;
    return Padding(
      // Directional, so the row starts at the correct edge in Urdu.
      padding: const EdgeInsetsDirectional.only(end: 8),
      child: ChoiceChip(
        label: Text(label),
        selected: selected,
        onSelected: (_) => onTap(),
        labelStyle: TextStyle(
          fontSize: 12,
          fontWeight: FontWeight.w600,
          color: selected ? primary : null,
        ),
        selectedColor: primary.withValues(alpha: 0.14),
        showCheckmark: false,
      ),
    );
  }
}

class _BillerRow extends StatelessWidget {
  const _BillerRow({required this.biller, required this.onTap});
  final Biller biller;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.65);
    return Card(
      elevation: 0,
      margin: const EdgeInsets.only(bottom: 8),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(14),
        side: BorderSide(color: Theme.of(context).colorScheme.primary.withValues(alpha: 0.10)),
      ),
      child: ListTile(
        onTap: onTap,
        leading: CircleAvatar(
          backgroundColor:
              Theme.of(context).colorScheme.primary.withValues(alpha: 0.12),
          child: Icon(categoryIcon(biller.category),
              size: 20, color: Theme.of(context).colorScheme.primary),
        ),
        title: Text(biller.name,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 14)),
        subtitle: Text(biller.referenceHint,
            maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12, color: muted)),
        trailing: const Icon(Icons.chevron_right_rounded),
      ),
    );
  }
}

class _SavedRow extends StatelessWidget {
  const _SavedRow({required this.saved, required this.onTap, required this.onForget});
  final SavedBiller saved;
  final VoidCallback onTap;
  final VoidCallback onForget;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.65);
    final primary = Theme.of(context).colorScheme.primary;
    return Card(
      elevation: 0,
      margin: const EdgeInsets.only(bottom: 8),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(14),
        side: BorderSide(color: primary.withValues(alpha: 0.18)),
      ),
      child: ListTile(
        onTap: onTap,
        leading: CircleAvatar(
          backgroundColor: primary.withValues(alpha: 0.12),
          child: Icon(categoryIcon(saved.category), size: 20, color: primary),
        ),
        title: Text(
          saved.nickname?.isNotEmpty == true ? saved.nickname! : saved.billerName,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 14),
        ),
        // A reference is an identifier, not prose: forced LTR so an Urdu layout
        // cannot mirror the digits. `Handle` makes the same argument for tags.
        subtitle: Directionality(
          textDirection: TextDirection.ltr,
          child: Text(saved.reference, style: TextStyle(fontSize: 12, color: muted)),
        ),
        trailing: IconButton(
          icon: const Icon(Icons.close_rounded, size: 18),
          color: muted,
          onPressed: onForget,
        ),
      ),
    );
  }
}

class _HistoryRow extends StatelessWidget {
  const _HistoryRow({required this.bill});
  final models.Bill bill;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.65);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 8),
      child: Row(children: [
        Avatar(bill.billerName),
        const SizedBox(width: 12),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(bill.billerName,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 13)),
            Text('${bill.period} · ${shortDate(bill.paidAt ?? bill.createdAt)}',
                style: TextStyle(fontSize: 11, color: muted)),
          ]),
        ),
        Column(crossAxisAlignment: CrossAxisAlignment.end, children: [
          Money(bill.total, bill.asset, direction: 'out', size: 14),
          const SizedBox(height: 2),
          StatusPill(bill.status),
        ]),
      ]),
    );
  }
}

/// One icon per category, so the directory scans by shape before it scans by
/// word — which is the difference between finding your electricity company in
/// two seconds and reading nine names.
IconData categoryIcon(String category) => switch (category) {
      'electricity' => Icons.bolt_rounded,
      'gas' => Icons.local_fire_department_rounded,
      'water' => Icons.water_drop_rounded,
      'telecom' => Icons.phone_rounded,
      'internet' => Icons.wifi_rounded,
      'tv' => Icons.tv_rounded,
      'education' => Icons.school_rounded,
      'insurance' => Icons.shield_rounded,
      'government' => Icons.account_balance_rounded,
      _ => Icons.receipt_long_rounded,
    };
