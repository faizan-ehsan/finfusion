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
import 'checkout_screen.dart' show BusinessHeader;

/// `/invoice/:token` — an invoice from a business, paid in the app (M06, P6.11).
///
/// The bill in full — lines, tax, what has been paid and what is owed, when it
/// is due — and then all of what is owed, or part of it where the business
/// allows that, through an ordinary checkout. The PDF is the web page's; the
/// phone shows the same figures.
class InvoiceScreen extends ConsumerStatefulWidget {
  const InvoiceScreen({super.key, required this.token});
  final String token;

  @override
  ConsumerState<InvoiceScreen> createState() => _InvoiceScreenState();
}

class _InvoiceScreenState extends ConsumerState<InvoiceScreen> {
  final _amount = TextEditingController();
  bool _part = false;
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _amount.dispose();
    super.dispose();
  }

  String? _problem(Translator t, BusinessInvoice inv) {
    if (!_part) return null;
    final scale = scaleFor(inv.asset);
    final v = minorOf(_amount.text, scale);
    final due = minorOf(inv.amountDue, scale);
    final min = inv.minimumPayment == null ? null : minorOf(inv.minimumPayment!, scale);
    if (v == null) return t('biz.link.amountBad');
    if (due != null && v > due) return t('biz.fail.more_than_due');
    if (min != null && v < min) return t('biz.invoice.atLeast', {'min': money(inv.minimumPayment!, asset: inv.asset)});
    return null;
  }

  Future<void> _pay(BusinessInvoice inv) async {
    final t = ref.read(tProvider);
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final opened = await ref.read(merchantRepoProvider).payInvoice(widget.token, amount: _part ? _amount.text.trim() : null);
      if (mounted) context.go('/checkout/${opened.id}');
    } catch (e) {
      if (mounted) setState(() => _error = bizError(t, e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final invoice = ref.watch(businessInvoiceProvider(widget.token));
    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/home')),
        title: Text(t('biz.invoice.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.5,
        child: SafeArea(
          child: invoice.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(child: LoadFailed(message: t('biz.invoice.notFound'), onRetry: () => ref.invalidate(businessInvoiceProvider(widget.token)))),
            data: (inv) => _body(context, t, inv),
          ),
        ),
      ),
    );
  }

  Widget _body(BuildContext context, Translator t, BusinessInvoice inv) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final problem = _problem(t, inv);
    final statusKey = inv.status == 'paid'
        ? 'biz.invoice.paid'
        : inv.status == 'void'
            ? 'biz.invoice.void'
            : inv.overdue
                ? 'biz.invoice.overdue'
                : inv.status == 'partially_paid'
                    ? 'biz.invoice.partly'
                    : 'biz.invoice.open';
    return ListView(
      padding: const EdgeInsets.fromLTRB(20, 8, 20, 40),
      children: [
        BusinessHeader(brand: inv.merchant),
        const SizedBox(height: 14),
        GlassCard(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(children: [
              Expanded(
                child: Text(t('biz.invoice.number', {'number': inv.number ?? '—'}),
                    style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
              ),
              Chip(label: Text(t(statusKey)), visualDensity: VisualDensity.compact),
            ]),
            if (inv.billTo.name != null) Text(t('biz.invoice.billTo', {'name': inv.billTo.name!}), style: TextStyle(fontSize: 12, color: muted)),
            Text(t('biz.invoice.due', {'date': fmtDate(context, inv.dueAt)}), style: TextStyle(fontSize: 12, color: inv.overdue ? Theme.of(context).colorScheme.error : muted)),
            const Divider(height: 20),
            for (final line in inv.items)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 3),
                child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Expanded(
                    child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      Text(line.description),
                      Text('${line.quantity} × ${money(line.unitAmount, asset: inv.asset)}',
                          textDirection: TextDirection.ltr, style: TextStyle(fontSize: 11, color: muted)),
                    ]),
                  ),
                  Text(money(line.total, asset: inv.asset), textDirection: TextDirection.ltr),
                ]),
              ),
            const Divider(height: 20),
            _Sum(t('biz.invoice.subtotal'), money(inv.subtotal, asset: inv.asset)),
            _Sum(inv.taxLabel, money(inv.tax, asset: inv.asset)),
            _Sum(t('biz.invoice.total'), money(inv.total, asset: inv.asset), strong: true),
            if (minorOf(inv.amountPaid, 8) != null)
              _Sum(t('biz.invoice.paidSoFar'), money(inv.amountPaid, asset: inv.asset)),
            _Sum(t('biz.invoice.amountDue'), money(inv.amountDue, asset: inv.asset), strong: true),
            if (inv.notes != null) ...[const SizedBox(height: 8), Text(inv.notes!, style: TextStyle(fontSize: 12, color: muted))],
          ]),
        ),
        const SizedBox(height: 16),
        if (inv.mode == 'test')
          ErrorBanner(t('biz.pay.testBody', {'name': inv.merchant.name}))
        else if (inv.payable) ...[
          if (inv.allowPartial)
            SwitchListTile(
              key: const Key('invoice-part'),
              contentPadding: EdgeInsets.zero,
              value: _part,
              onChanged: (v) => setState(() => _part = v),
              title: Text(t('biz.invoice.payPart')),
              subtitle: Text(t('biz.invoice.atLeast', {'min': money(inv.minimumPayment ?? '0', asset: inv.asset)})),
            ),
          if (_part)
            TextField(
              key: const Key('invoice-amount'),
              controller: _amount,
              keyboardType: const TextInputType.numberWithOptions(decimal: true),
              textDirection: TextDirection.ltr,
              onChanged: (_) => setState(() {}),
              decoration: InputDecoration(labelText: t('biz.link.amount', {'asset': inv.asset}), errorText: _amount.text.isEmpty ? null : problem),
            ),
          if (_error != null) ...[const SizedBox(height: 10), ErrorBanner(_error!)],
          const SizedBox(height: 16),
          GradientButton(
            key: const Key('invoice-pay'),
            label: _part && problem == null && _amount.text.isNotEmpty
                ? t('biz.pay.pay', {'amount': money(_amount.text.trim(), asset: inv.asset)})
                : t('biz.pay.pay', {'amount': money(inv.amountDue, asset: inv.asset)}),
            icon: Icons.lock_rounded,
            loading: _busy,
            onPressed: _busy || problem != null || (_part && _amount.text.isEmpty) ? null : () => _pay(inv),
          ),
        ],
      ],
    );
  }
}

class _Sum extends StatelessWidget {
  const _Sum(this.label, this.value, {this.strong = false});
  final String label;
  final String value;
  final bool strong;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.symmetric(vertical: 2),
        child: Row(children: [
          Expanded(child: Text(label, style: TextStyle(fontWeight: strong ? FontWeight.w700 : FontWeight.w400))),
          Text(value, textDirection: TextDirection.ltr, style: TextStyle(fontWeight: strong ? FontWeight.w800 : FontWeight.w500)),
        ]),
      );
}
