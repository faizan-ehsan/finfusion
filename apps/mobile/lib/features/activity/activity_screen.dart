import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/payments_models.dart';
import '../../core/payments_repo.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import '../business/business_widgets.dart';
import '../money/m04_widgets.dart';

/// `/activity` — everything that moved, newest first (mobile screen 13).
///
/// "Unified history, filters, search, export. Infinite scroll." It did not exist
/// until P6.11: the Pay hub's Activity tile and the send receipt's "View" both
/// pointed at a route nothing served, and `activityProvider` had been fetching
/// a first page for the home preview that no screen could open in full.
///
/// The filters and the search work on what is loaded — the feed endpoint takes
/// a cursor and nothing else — and the list keeps loading pages as it is
/// scrolled, so "search" reaches as far back as the reader has scrolled. That is
/// said under the search field rather than discovered. The statement export is
/// the web's (`/activity/export`): saving a file needs plugins this app does not
/// have, the same limit `transfer_status_screen.dart` records for receipts.
class ActivityScreen extends ConsumerStatefulWidget {
  const ActivityScreen({super.key});

  @override
  ConsumerState<ActivityScreen> createState() => _ActivityScreenState();
}

/// The filter chips: all, money in, money out, businesses, not settled yet.
const _filters = ['all', 'in', 'out', 'business', 'pending'];

class _ActivityScreenState extends ConsumerState<ActivityScreen> {
  final _rows = <ActivityItem>[];
  final _scroll = ScrollController();
  final _search = TextEditingController();
  String? _cursor;
  bool _loading = false;
  bool _done = false;
  bool _first = true;
  String? _error;
  String _filter = 'all';

  @override
  void initState() {
    super.initState();
    _scroll.addListener(() {
      if (_scroll.position.pixels > _scroll.position.maxScrollExtent - 400) _more();
    });
    _more();
  }

  @override
  void dispose() {
    _scroll.dispose();
    _search.dispose();
    super.dispose();
  }

  Future<void> _more() async {
    if (_loading || _done) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final page = await ref.read(paymentsRepoProvider).activityPage(cursor: _cursor);
      if (!mounted) return;
      setState(() {
        _rows.addAll(page.rows);
        _cursor = page.next;
        _done = page.next == null;
        _first = false;
      });
    } catch (e) {
      if (mounted) setState(() => _error = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _refresh() async {
    setState(() {
      _rows.clear();
      _cursor = null;
      _done = false;
      _first = true;
    });
    await _more();
  }

  bool _matches(ActivityItem i) {
    final ok = switch (_filter) {
      'in' => i.direction == 'in',
      'out' => i.direction == 'out',
      'business' => i.kind.startsWith('merchant_'),
      'pending' => RegExp('pending|processing|initiated', caseSensitive: false).hasMatch(i.status),
      _ => true,
    };
    if (!ok) return false;
    final q = _search.text.trim().toLowerCase();
    if (q.isEmpty) return true;
    return [i.counterparty, i.counterpartyDetail ?? '', i.note ?? '', i.amount, i.asset]
        .any((s) => s.toLowerCase().contains(q));
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final shown = _rows.where(_matches).toList();

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/pay')),
        title: Text(t('act.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.5,
        child: SafeArea(
          child: RefreshIndicator(
            onRefresh: _refresh,
            child: ListView(
              controller: _scroll,
              physics: const AlwaysScrollableScrollPhysics(),
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
              children: [
                GlassField(
                  controller: _search,
                  label: t('act.search'),
                  icon: Icons.search_rounded,
                  onChanged: (_) => setState(() {}),
                ),
                Padding(
                  padding: const EdgeInsets.only(top: 6, left: 4, right: 4),
                  child: Text(t('act.searchHint'), style: TextStyle(fontSize: 11, color: muted)),
                ),
                const SizedBox(height: 10),
                SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  child: Row(children: [
                    for (final f in _filters)
                      Padding(
                        padding: const EdgeInsetsDirectional.only(end: 8),
                        child: ChoiceChip(
                          key: Key('filter-$f'),
                          label: Text(t('act.filter.$f')),
                          selected: _filter == f,
                          onSelected: (_) => setState(() => _filter = f),
                        ),
                      ),
                  ]),
                ),
                const SizedBox(height: 12),
                if (_first && _loading) const Padding(padding: EdgeInsets.all(40), child: Center(child: CircularProgressIndicator())),
                if (!_first && shown.isEmpty && _error == null)
                  EmptyState(
                    icon: Icons.receipt_long_rounded,
                    title: _rows.isEmpty ? t('act.empty') : t('act.noMatch'),
                    body: _rows.isEmpty ? t('act.emptyBody') : t('act.noMatchBody'),
                  ),
                for (final item in shown) _Row(item: item),
                if (_error != null) LoadFailed(message: _error!, onRetry: _more),
                if (!_first && !_done && _error == null)
                  Padding(
                    padding: const EdgeInsets.all(12),
                    child: Center(
                      child: _loading
                          ? const CircularProgressIndicator()
                          : OutlinedButton(style: compactButton, onPressed: _more, child: Text(t('act.more'))),
                    ),
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _Row extends ConsumerWidget {
  const _Row({required this.item});
  final ActivityItem item;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final incoming = item.direction == 'in';
    final settled = RegExp('settled|succeeded|completed|paid|delivered', caseSensitive: false).hasMatch(item.status);
    return Card(
      margin: const EdgeInsets.only(bottom: 8),
      elevation: 0,
      color: Theme.of(context).colorScheme.surface.withValues(alpha: 0.7),
      child: ListTile(
        key: Key('activity-${item.id}'),
        onTap: () => context.go('/activity/${item.id}'),
        leading: CircleAvatar(
          backgroundColor: (incoming ? Colors.green : Theme.of(context).colorScheme.primary).withValues(alpha: 0.12),
          child: Icon(kindIcon(item.kind), color: incoming ? Colors.green : Theme.of(context).colorScheme.primary, size: 20),
        ),
        title: Text(item.counterparty, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontWeight: FontWeight.w600)),
        subtitle: Text(
          [kindLabel(t, item), fmtDate(context, item.occurredAt), if (!settled) statusLabel(t, item.status)].join(' · '),
          style: TextStyle(fontSize: 12, color: muted),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
        trailing: Text(
          '${incoming ? '+' : '−'}${money(item.total, asset: item.asset)}',
          textDirection: TextDirection.ltr,
          style: TextStyle(fontWeight: FontWeight.w700, color: incoming ? Colors.green : null),
        ),
      ),
    );
  }
}

/// What kind of movement it was, in words — the direction decides for a plain payment.
String kindLabel(Translator t, ActivityItem i) {
  if (i.kind == 'payment' || i.kind == 'remittance' || i.kind == 'card') {
    return t('act.kind.${i.kind}_${i.direction}');
  }
  return t('act.kind.${i.kind}');
}

/// A status word the services send, in the reader's language when it is one people meet.
String statusLabel(Translator t, String status) {
  final key = 'act.status.${status.toLowerCase()}';
  final word = t(key);
  return word == key ? status.replaceAll('_', ' ') : word;
}

IconData kindIcon(String kind) => switch (kind) {
      'transfer' => Icons.account_balance_rounded,
      'link_payment' => Icons.link_rounded,
      'bill' => Icons.receipt_rounded,
      'topup' => Icons.smartphone_rounded,
      'donation' => Icons.favorite_rounded,
      'voucher' => Icons.confirmation_number_rounded,
      'remittance' => Icons.public_rounded,
      'merchant_payment' => Icons.shopping_bag_rounded,
      'merchant_refund' => Icons.undo_rounded,
      'merchant_withdrawal' => Icons.storefront_rounded,
      'card' => Icons.credit_card_rounded,
      _ => Icons.swap_horiz_rounded,
    };
