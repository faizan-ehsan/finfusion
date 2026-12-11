import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/merchant_models.dart';
import '../../core/merchant_repo.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';
import 'business_widgets.dart';

/// `/disputes` — the customer's resolution center on the phone (M06, P6.11).
///
/// The same two lists as the web page, because they are one task: the disputes
/// already open, and the purchases that could still be disputed, each with the
/// action beside it. Only live payments to FinFusion businesses are here — a test
/// payment is a business's sandbox, not anybody's money.
class DisputesScreen extends ConsumerStatefulWidget {
  const DisputesScreen({super.key});

  @override
  ConsumerState<DisputesScreen> createState() => _DisputesScreenState();
}

class _DisputesScreenState extends ConsumerState<DisputesScreen> {
  final _disputes = <CustomerDispute>[];
  final _purchases = <BusinessPayment>[];
  String? _disputesNext;
  String? _purchasesNext;
  bool _loaded = false;
  String? _loadingMore;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final t = ref.read(tProvider);
    setState(() => _error = null);
    try {
      final repo = ref.read(merchantRepoProvider);
      final d = await repo.myDisputes();
      final p = await repo.myPayments();
      if (!mounted) return;
      setState(() {
        _disputes
          ..clear()
          ..addAll(d.rows);
        _purchases
          ..clear()
          ..addAll(p.rows);
        _disputesNext = d.next;
        _purchasesNext = p.next;
        _loaded = true;
      });
    } catch (e) {
      if (mounted) setState(() => _error = bizError(t, e));
    }
  }

  Future<void> _more(String which) async {
    final t = ref.read(tProvider);
    setState(() => _loadingMore = which);
    try {
      final repo = ref.read(merchantRepoProvider);
      if (which == 'disputes') {
        final d = await repo.myDisputes(cursor: _disputesNext);
        if (!mounted) return;
        setState(() {
          _disputes.addAll(d.rows);
          _disputesNext = d.next;
        });
      } else {
        final p = await repo.myPayments(cursor: _purchasesNext);
        if (!mounted) return;
        setState(() {
          _purchases.addAll(p.rows);
          _purchasesNext = p.next;
        });
      }
    } catch (e) {
      if (mounted) setState(() => _error = bizError(t, e));
    } finally {
      if (mounted) setState(() => _loadingMore = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final heading = TextStyle(fontSize: 11, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted);

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/home')),
        title: Text(t('biz.disputes.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.5,
        child: SafeArea(
          child: RefreshIndicator(
            onRefresh: _load,
            child: ListView(
              physics: const AlwaysScrollableScrollPhysics(),
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
              children: [
                Text(t('biz.disputes.intro'), style: TextStyle(fontSize: 13, color: muted)),
                const SizedBox(height: 16),
                if (_error != null) LoadFailed(message: _error!, onRetry: _load),
                if (!_loaded && _error == null) const Padding(padding: EdgeInsets.all(40), child: Center(child: CircularProgressIndicator())),
                if (_loaded) ...[
                  Text(t('biz.disputes.yours').toUpperCase(), style: heading),
                  const SizedBox(height: 8),
                  if (_disputes.isEmpty)
                    EmptyState(icon: Icons.verified_user_outlined, title: t('biz.disputes.none'), body: t('biz.disputes.noneBody')),
                  for (final d in _disputes) _DisputeRow(d: d),
                  if (_disputesNext != null) _MoreButton(busy: _loadingMore == 'disputes', onPressed: () => _more('disputes')),
                  const SizedBox(height: 22),
                  Text(t('biz.disputes.purchases').toUpperCase(), style: heading),
                  const SizedBox(height: 4),
                  Text(t('biz.disputes.purchasesBody', {'days': disputeWindowDays}), style: TextStyle(fontSize: 12, color: muted)),
                  const SizedBox(height: 8),
                  if (_purchases.isEmpty)
                    EmptyState(icon: Icons.shopping_bag_outlined, title: t('biz.disputes.noPurchases'), body: t('biz.disputes.noPurchasesBody')),
                  for (final p in _purchases) _PurchaseRow(p: p),
                  if (_purchasesNext != null) _MoreButton(busy: _loadingMore == 'purchases', onPressed: () => _more('purchases')),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _MoreButton extends ConsumerWidget {
  const _MoreButton({required this.busy, required this.onPressed});
  final bool busy;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context, WidgetRef ref) => Center(
        child: busy
            ? const Padding(padding: EdgeInsets.all(8), child: CircularProgressIndicator())
            : TextButton(onPressed: onPressed, child: Text(ref.watch(tProvider)('act.more'))),
      );
}

class _DisputeRow extends ConsumerWidget {
  const _DisputeRow({required this.d});
  final CustomerDispute d;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return Card(
      elevation: 0,
      margin: const EdgeInsets.only(bottom: 8),
      color: Theme.of(context).colorScheme.surface.withValues(alpha: 0.7),
      child: InkWell(
        key: Key('dispute-${d.id}'),
        borderRadius: BorderRadius.circular(12),
        onTap: () => context.go('/disputes/${d.id}'),
        child: Padding(
          padding: const EdgeInsets.all(12),
          child: Row(children: [
            const Icon(Icons.report_gmailerrorred_rounded),
            const SizedBox(width: 12),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(d.merchant?.name ?? t('biz.aBusiness'), style: const TextStyle(fontWeight: FontWeight.w700)),
                Text('${disputeReasonLabel(t, d.reasonCode)} · ${t('biz.opened', {'date': fmtDate(context, d.createdAt)})}',
                    style: TextStyle(fontSize: 12, color: muted)),
                const SizedBox(height: 4),
                DisputeStateChip(d.state),
              ]),
            ),
            Text(money(d.amount, asset: d.asset), textDirection: TextDirection.ltr, style: const TextStyle(fontWeight: FontWeight.w700)),
          ]),
        ),
      ),
    );
  }
}

class _PurchaseRow extends ConsumerWidget {
  const _PurchaseRow({required this.p});
  final BusinessPayment p;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final canDispute = p.dispute == null && minorOf(p.disputable ?? '0', 8) != null;
    final windowEnds = DateTime.tryParse(p.disputeWindowEndsAt ?? '');
    final windowClosed = windowEnds != null && windowEnds.isBefore(DateTime.now());
    return Card(
      elevation: 0,
      margin: const EdgeInsets.only(bottom: 8),
      color: Theme.of(context).colorScheme.surface.withValues(alpha: 0.7),
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            const Icon(Icons.shopping_bag_outlined),
            const SizedBox(width: 12),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(p.merchant.name, style: const TextStyle(fontWeight: FontWeight.w700)),
                Text([fmtDate(context, p.paidAt), if (p.description != null) p.description!].join(' · '),
                    maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12, color: muted)),
              ]),
            ),
            Text(money(p.amount ?? '0', asset: p.asset), textDirection: TextDirection.ltr, style: const TextStyle(fontWeight: FontWeight.w700)),
          ]),
          Align(
            alignment: AlignmentDirectional.centerEnd,
            child: p.dispute != null
                ? TextButton(onPressed: () => context.go('/disputes/${p.dispute!.id}'), child: Text(t('biz.viewDispute')))
                : canDispute
                    ? OutlinedButton(
                        key: Key('dispute-purchase-${p.id}'),
                        style: compactButton,
                        onPressed: () => showOpenDisputeSheet(context, p),
                        child: Text(t('biz.dispute')),
                      )
                    : Padding(
                        padding: const EdgeInsets.only(top: 6),
                        child: Text(windowClosed ? t('biz.windowClosedTag') : t('biz.nothingLeftTag'),
                            style: TextStyle(fontSize: 12, color: muted)),
                      ),
          ),
        ]),
      ),
    );
  }
}
