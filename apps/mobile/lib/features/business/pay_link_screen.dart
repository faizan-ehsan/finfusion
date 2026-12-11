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

/// `/checkout/l/:slug` — a business's payment link, or the QR on its counter (M06, P6.11).
///
/// At a fixed price it is one tap to the checkout; where the business lets the
/// customer choose (a tip jar, a counter QR), the amount is typed here and
/// checked against the range before the checkout opens.
class PayLinkScreen extends ConsumerStatefulWidget {
  const PayLinkScreen({super.key, required this.slug});
  final String slug;

  @override
  ConsumerState<PayLinkScreen> createState() => _PayLinkScreenState();
}

class _PayLinkScreenState extends ConsumerState<PayLinkScreen> {
  final _amount = TextEditingController();
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _amount.dispose();
    super.dispose();
  }

  /// Null when the typed amount is fine; otherwise why not.
  String? _problem(Translator t, BusinessLink l) {
    if (l.amount != null) return null;
    final scale = scaleFor(l.asset);
    final v = minorOf(_amount.text, scale);
    if (v == null) return t('biz.link.amountBad');
    final min = l.minAmount == null ? null : minorOf(l.minAmount!, scale);
    final max = l.maxAmount == null ? null : minorOf(l.maxAmount!, scale);
    if ((min != null && v < min) || (max != null && v > max)) return _range(t, l);
    return null;
  }

  String _range(Translator t, BusinessLink l) {
    if (l.minAmount != null && l.maxAmount != null) {
      return t('biz.link.range', {'min': money(l.minAmount!, asset: l.asset), 'max': money(l.maxAmount!, asset: l.asset)});
    }
    if (l.minAmount != null) return t('biz.link.min', {'min': money(l.minAmount!, asset: l.asset)});
    if (l.maxAmount != null) return t('biz.link.max', {'max': money(l.maxAmount!, asset: l.asset)});
    return t('biz.link.any');
  }

  Future<void> _open(BusinessLink l) async {
    final t = ref.read(tProvider);
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final opened = await ref.read(merchantRepoProvider).openLink(l.slug, amount: l.amount == null ? _amount.text.trim() : null);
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
    final link = ref.watch(businessLinkProvider(widget.slug));
    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/pay')),
        title: Text(t('biz.pay.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.6,
        child: SafeArea(
          child: link.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(child: LoadFailed(message: t('biz.link.notFound'), onRetry: () => ref.invalidate(businessLinkProvider(widget.slug)))),
            data: (l) {
              final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
              final problem = _problem(t, l);
              return ListView(
                padding: const EdgeInsets.fromLTRB(20, 8, 20, 40),
                children: [
                  BusinessHeader(brand: l.merchant),
                  const SizedBox(height: 16),
                  GlassCard(
                    child: Column(children: [
                      Text(l.title, textAlign: TextAlign.center, style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w800)),
                      if (l.description != null) Text(l.description!, textAlign: TextAlign.center, style: TextStyle(color: muted)),
                      const SizedBox(height: 10),
                      if (l.amount != null)
                        Text(money(l.amount!, asset: l.asset), textDirection: TextDirection.ltr, style: const TextStyle(fontSize: 30, fontWeight: FontWeight.w800))
                      else
                        Text(_range(t, l), style: TextStyle(fontSize: 13, color: muted)),
                    ]),
                  ),
                  const SizedBox(height: 16),
                  if (!l.available)
                    ErrorBanner(t('biz.link.unavailable'))
                  else if (l.mode == 'test')
                    ErrorBanner(t('biz.pay.testBody', {'name': l.merchant.name}))
                  else ...[
                    if (l.amount == null)
                      TextField(
                        key: const Key('link-amount'),
                        controller: _amount,
                        keyboardType: const TextInputType.numberWithOptions(decimal: true),
                        textDirection: TextDirection.ltr,
                        onChanged: (_) => setState(() {}),
                        decoration: InputDecoration(
                          labelText: t('biz.link.amount', {'asset': l.asset}),
                          errorText: _amount.text.isEmpty ? null : problem,
                        ),
                      ),
                    if (_error != null) ...[const SizedBox(height: 10), ErrorBanner(_error!)],
                    const SizedBox(height: 16),
                    GradientButton(
                      key: const Key('link-continue'),
                      label: t('biz.link.continue'),
                      icon: Icons.arrow_forward_rounded,
                      loading: _busy,
                      onPressed: problem != null || _busy ? null : () => _open(l),
                    ),
                  ],
                ],
              );
            },
          ),
        ),
      ),
    );
  }
}
