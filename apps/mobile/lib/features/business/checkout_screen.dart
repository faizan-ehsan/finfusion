import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/cards_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/merchant_models.dart';
import '../../core/merchant_repo.dart';
import '../../core/payments_repo.dart' show activityProvider;
import '../../widgets/common.dart';
import '../../widgets/step_up_sheet.dart';
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';
import 'business_widgets.dart';

/// `/checkout/:id` — paying a business, in the app (M06, P6.11).
///
/// The phone's hosted checkout: who is asking, for what, how much — then the
/// wallet or a FinFusion card. A card may answer with 3-D Secure; the challenge
/// opens on the card's own screen and comes back here (`?after3ds=1`) to finish.
/// A checkout that keeps the method on file (a subscription's first payment) is
/// consent, so the service asks for a step-up and the sheet completes it here.
///
/// The same path as the web page, so a business's link or QR — scanned, or
/// opened from a notification — lands on the same checkout in either app.
///
/// A **test** checkout belongs to a business's sandbox and is paid with chosen
/// outcomes on the web page; the phone pays real ones, and says so.
class CheckoutScreen extends ConsumerStatefulWidget {
  const CheckoutScreen({super.key, required this.id, this.after3ds = false});
  final String id;

  /// Back from the card's 3-D Secure screen: finish the payment.
  final bool after3ds;

  @override
  ConsumerState<CheckoutScreen> createState() => _CheckoutScreenState();
}

class _CheckoutScreenState extends ConsumerState<CheckoutScreen> {
  String? _method;
  String? _cardId;
  bool _busy = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    if (widget.after3ds) WidgetsBinding.instance.addPostFrameCallback((_) => _confirm());
  }

  Future<void> _confirm() async {
    final t = ref.read(tProvider);
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final repo = ref.read(merchantRepoProvider);
      // Back from the card's screen after the check was answered — or declined,
      // or left: finish only a payment that is still waiting on it.
      final s = await repo.session(widget.id);
      if (s.status != 'requires_action' && s.status != 'processing') return;
      final r = await repo.confirm(widget.id);
      _settle(r, t);
    } catch (e) {
      if (mounted) setState(() => _error = bizError(t, e));
    } finally {
      ref.invalidate(checkoutSessionProvider(widget.id));
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _pay(CheckoutSession s, {bool retried = false}) async {
    final t = ref.read(tProvider);
    final method = _method ?? s.allowedMethods.first;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final r = await ref.read(merchantRepoProvider).pay(s.id, method: method, cardId: method == 'card' ? _cardId : null);
      _settle(r, t, session: s);
    } catch (e) {
      if (!retried && isStepUpRequired(e) && mounted) {
        setState(() => _busy = false);
        final ok = await showStepUpSheet(context, ref, reason: t('biz.pay.stepUp', {'name': s.merchant.name}));
        if (ok && mounted) return _pay(s, retried: true);
      } else if (mounted) {
        setState(() => _error = bizError(t, e));
      }
    } finally {
      ref.invalidate(checkoutSessionProvider(widget.id));
      if (mounted) setState(() => _busy = false);
    }
  }

  void _settle(CheckoutPayResult r, Translator t, {CheckoutSession? session}) {
    if (r.payment.status == 'succeeded') {
      ref.invalidate(activityProvider);
      return;
    }
    final next = r.nextAction;
    if (r.payment.status == 'requires_action' && next != null && mounted) {
      context.go(Uri(path: '/cards/3ds', queryParameters: {
        'challengeId': next.challengeId,
        if (next.authorizationId != null) 'authorizationId': next.authorizationId!,
        if (_cardId != null) 'cardId': _cardId!,
        if (session != null) 'merchant': session.merchant.name,
        if (session != null) 'amount': session.amount,
        if (session != null) 'asset': session.asset,
        if (next.expiresAt != null) 'expiresAt': next.expiresAt!,
        if (next.demoCode != null) 'demo': next.demoCode!,
        'returnTo': '/checkout/${widget.id}?after3ds=1',
      }).toString());
      return;
    }
    if (mounted) setState(() => _error = bizFailureText(t, r.payment.failure));
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final session = ref.watch(checkoutSessionProvider(widget.id));
    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/home')),
        title: Text(t('biz.pay.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.6,
        child: SafeArea(
          child: session.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(
              child: LoadFailed(message: t('biz.pay.notFound'), onRetry: () => ref.invalidate(checkoutSessionProvider(widget.id))),
            ),
            data: (s) => _body(context, t, s),
          ),
        ),
      ),
    );
  }

  Widget _body(BuildContext context, Translator t, CheckoutSession s) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final method = _method ?? (s.allowedMethods.isEmpty ? 'wallet' : s.allowedMethods.first);

    final header = BusinessHeader(brand: s.merchant);
    final summary = GlassCard(
      child: Column(children: [
        if (s.description != null) Text(s.description!, textAlign: TextAlign.center, style: TextStyle(color: muted)),
        for (final li in s.lineItems)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 3),
            child: Row(children: [
              Expanded(child: Text('${li.quantity} × ${li.name}', style: const TextStyle(fontSize: 13))),
              Text(money(li.amount, asset: s.asset), textDirection: TextDirection.ltr, style: const TextStyle(fontSize: 13)),
            ]),
          ),
        const SizedBox(height: 6),
        Text(money(s.amount, asset: s.asset),
            key: const Key('checkout-amount'),
            textDirection: TextDirection.ltr,
            style: const TextStyle(fontSize: 30, fontWeight: FontWeight.w800)),
        if (s.orderReference != null) Text(t('biz.pay.reference', {'ref': s.orderReference!}), style: TextStyle(fontSize: 12, color: muted)),
      ]),
    );

    // Terminal states first: paid, expired, cancelled — and a test checkout.
    if (s.status == 'completed') {
      return _Final(
        header: header,
        icon: Icons.check_circle_rounded,
        color: Colors.green,
        title: t('biz.pay.paidTitle'),
        body: t('biz.pay.paidBody', {'amount': money(s.amount, asset: s.asset), 'name': s.merchant.name}),
        action: GradientButton(label: t('action.done'), icon: Icons.check_rounded, onPressed: () => context.go('/activity')),
      );
    }
    if (s.status == 'expired' || s.status == 'canceled') {
      return _Final(
        header: header,
        icon: Icons.timer_off_rounded,
        color: Theme.of(context).colorScheme.outline,
        title: s.status == 'expired' ? t('biz.pay.expired') : t('biz.pay.canceled'),
        body: t('biz.pay.endedBody', {'name': s.merchant.name}),
      );
    }
    if (s.mode == 'test') {
      return _Final(
        header: header,
        icon: Icons.science_rounded,
        color: Colors.orange,
        title: t('biz.pay.testTitle'),
        body: t('biz.pay.testBody', {'name': s.merchant.name}),
      );
    }

    final cards = ref.watch(cardsProvider);
    final usable = cards.value?.where((c) => c.status == 'active' && c.asset == s.asset).toList() ?? [];
    final ready = method == 'wallet' || (_cardId != null && usable.any((c) => c.id == _cardId));

    return ListView(
      padding: const EdgeInsets.fromLTRB(20, 8, 20, 40),
      children: [
        header,
        const SizedBox(height: 12),
        summary,
        if (s.lastError != null && _error == null) ...[const SizedBox(height: 10), ErrorBanner(bizFailureText(t, s.lastError))],
        const SizedBox(height: 16),
        Text(t('biz.pay.payWith'), style: const TextStyle(fontWeight: FontWeight.w700)),
        const SizedBox(height: 8),
        if (s.allowedMethods.contains('wallet'))
          ChoiceTile(
            key: const Key('method-wallet'),
            selected: method == 'wallet',
            icon: Icons.account_balance_wallet_rounded,
            title: t('biz.wallet'),
            body: t('biz.walletBody', {'asset': s.asset}),
            onTap: () => setState(() => _method = 'wallet'),
          ),
        if (s.allowedMethods.contains('card'))
          ChoiceTile(
            key: const Key('method-card'),
            selected: method == 'card',
            icon: Icons.credit_card_rounded,
            title: t('biz.cardMethod'),
            body: t('biz.cardMethodBody'),
            onTap: () => setState(() => _method = 'card'),
          ),
        if (method == 'card')
          cards.isLoading
              ? const LinearProgressIndicator()
              : usable.isEmpty
                  ? Text(t('biz.noCards', {'asset': s.asset}), style: TextStyle(fontSize: 12, color: muted))
                  : Column(children: [
                      for (final c in usable)
                        ChoiceTile(
                          selected: _cardId == c.id,
                          title: c.label ?? c.scheme.toUpperCase(),
                          trailing: Text('•••• ${c.last4}', textDirection: TextDirection.ltr),
                          onTap: () => setState(() => _cardId = c.id),
                        ),
                    ]),
        if (s.savePaymentMethod)
          Padding(
            padding: const EdgeInsets.only(top: 6),
            child: Text(t('biz.pay.keepsMethod', {'name': s.merchant.name}), style: TextStyle(fontSize: 12, color: muted)),
          ),
        if (_error != null) ...[const SizedBox(height: 10), ErrorBanner(_error!)],
        const SizedBox(height: 16),
        GradientButton(
          key: const Key('checkout-pay'),
          label: t('biz.pay.pay', {'amount': money(s.amount, asset: s.asset)}),
          icon: Icons.lock_rounded,
          loading: _busy,
          onPressed: !ready || _busy ? null : () => _pay(s),
        ),
        const SizedBox(height: 8),
        Text(t('biz.pay.secure'), textAlign: TextAlign.center, style: TextStyle(fontSize: 11, color: muted)),
      ],
    );
  }
}

/// The business, as its pages show it: the name, and whether it is verified.
class BusinessHeader extends ConsumerWidget {
  const BusinessHeader({super.key, required this.brand});
  final BusinessBrand brand;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return Row(children: [
      CircleAvatar(
        backgroundColor: Theme.of(context).colorScheme.primary.withValues(alpha: 0.12),
        child: Text(brand.name.isEmpty ? '?' : brand.name.characters.first.toUpperCase(),
            style: TextStyle(fontWeight: FontWeight.w800, color: Theme.of(context).colorScheme.primary)),
      ),
      const SizedBox(width: 12),
      Expanded(
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(brand.name, style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
          Row(children: [
            Icon(brand.verified ? Icons.verified_rounded : Icons.info_outline_rounded, size: 14, color: brand.verified ? Colors.green : muted),
            const SizedBox(width: 4),
            Text(brand.verified ? t('biz.verified') : t('biz.unverified'), style: TextStyle(fontSize: 12, color: muted)),
          ]),
        ]),
      ),
    ]);
  }
}

class _Final extends StatelessWidget {
  const _Final({required this.header, required this.icon, required this.color, required this.title, required this.body, this.action});
  final Widget header;
  final IconData icon;
  final Color color;
  final String title;
  final String body;
  final Widget? action;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return ListView(
      padding: const EdgeInsets.fromLTRB(20, 8, 20, 40),
      children: [
        header,
        const SizedBox(height: 24),
        Semantics(
          liveRegion: true,
          child: GlassCard(
            key: const Key('checkout-final'),
            child: Column(children: [
              Icon(icon, size: 48, color: color),
              const SizedBox(height: 10),
              Text(title, textAlign: TextAlign.center, style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w800)),
              const SizedBox(height: 6),
              Text(body, textAlign: TextAlign.center, style: TextStyle(color: muted)),
            ]),
          ),
        ),
        if (action != null) ...[const SizedBox(height: 16), action!],
      ],
    );
  }
}
