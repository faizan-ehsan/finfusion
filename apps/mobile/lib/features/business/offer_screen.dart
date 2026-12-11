import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/cards_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/merchant_models.dart';
import '../../core/merchant_repo.dart';
import '../../widgets/common.dart';
import '../../widgets/step_up_sheet.dart';
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';
import 'business_widgets.dart';
import 'checkout_screen.dart' show BusinessHeader;

/// `/subscribe/:token` — a business's subscription offer, taken up in the app (M06, P6.6/P6.11).
///
/// The offer and its terms in full before anything is agreed — the price, how
/// often, the trial, when the first charge falls — and then the one thing it
/// needs: start the free trial (a method kept on file, nothing charged today,
/// signed in and stepped up), subscribe and pay the first period through the
/// checkout, or pay what a past-due one owes. Once it is running, it is managed
/// from Subscriptions.
class OfferScreen extends ConsumerStatefulWidget {
  const OfferScreen({super.key, required this.token});
  final String token;

  @override
  ConsumerState<OfferScreen> createState() => _OfferScreenState();
}

class _OfferScreenState extends ConsumerState<OfferScreen> {
  String _method = 'wallet';
  String? _cardId;
  bool _busy = false;
  String? _error;

  Future<void> _checkout() async {
    final t = ref.read(tProvider);
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final opened = await ref.read(merchantRepoProvider).offerCheckout(widget.token);
      if (mounted) context.go('/checkout/${opened.id}');
    } catch (e) {
      if (mounted) setState(() => _error = bizError(t, e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _startTrial(SubscriptionOffer o, {bool retried = false}) async {
    final t = ref.read(tProvider);
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await ref.read(merchantRepoProvider).startTrial(widget.token, method: _method, cardId: _method == 'card' ? _cardId : null);
      ref
        ..invalidate(subscriptionOfferProvider(widget.token))
        ..invalidate(mySubscriptionsProvider);
    } catch (e) {
      if (!retried && isStepUpRequired(e) && mounted) {
        setState(() => _busy = false);
        final ok = await showStepUpSheet(context, ref, reason: t('biz.subs.stepUp', {'name': o.merchant.name}));
        if (ok && mounted) return _startTrial(o, retried: true);
      } else if (mounted) {
        setState(() => _error = bizError(t, e));
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final offer = ref.watch(subscriptionOfferProvider(widget.token));
    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/home')),
        title: Text(t('biz.offer.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.5,
        child: SafeArea(
          child: offer.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(child: LoadFailed(message: t('biz.offer.notFound'), onRetry: () => ref.invalidate(subscriptionOfferProvider(widget.token)))),
            data: (o) => _body(context, t, o),
          ),
        ),
      ),
    );
  }

  Widget _body(BuildContext context, Translator t, SubscriptionOffer o) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final running = o.status == 'trialing' || o.status == 'active' || o.status == 'past_due';
    final cards = ref.watch(cardsProvider);
    final usable = cards.value?.where((c) => c.status == 'active' && c.asset == o.asset && c.type != 'disposable').toList() ?? [];
    final ready = _method == 'wallet' || (_cardId != null && usable.any((c) => c.id == _cardId));

    return ListView(
      padding: const EdgeInsets.fromLTRB(20, 8, 20, 40),
      children: [
        BusinessHeader(brand: o.merchant),
        const SizedBox(height: 14),
        GlassCard(
          child: Column(children: [
            Text(o.plan.name, textAlign: TextAlign.center, style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w800)),
            if (o.plan.description != null) Text(o.plan.description!, textAlign: TextAlign.center, style: TextStyle(color: muted)),
            const SizedBox(height: 8),
            Text(money(o.amount, asset: o.asset), textDirection: TextDirection.ltr, style: const TextStyle(fontSize: 28, fontWeight: FontWeight.w800)),
            Text(everyText(t, o.plan.interval, o.plan.intervalCount), style: TextStyle(color: muted)),
            if (o.trialDays > 0 && o.status == 'incomplete')
              Padding(padding: const EdgeInsets.only(top: 6), child: Text(t('biz.offer.trial', {'days': o.trialDays}), style: const TextStyle(fontWeight: FontWeight.w600))),
            const SizedBox(height: 8),
            SubscriptionStatusChip(o.status),
          ]),
        ),
        const SizedBox(height: 12),
        if (o.status == 'past_due' && o.dunning != null)
          ErrorBanner(t('biz.subs.overdue', {'amount': money(o.dunning!.amountDue, asset: o.asset)})),
        if (o.mode == 'test')
          ErrorBanner(t('biz.pay.testBody', {'name': o.merchant.name}))
        else if (o.status == 'canceled' || o.status == 'incomplete_expired')
          Text(o.status == 'canceled' ? t('biz.offer.ended', {'name': o.merchant.name}) : t('biz.offer.expired'), style: TextStyle(color: muted))
        else if (o.action == 'start_trial') ...[
          Text(t('biz.offer.trialBody', {'date': fmtDate(context, DateTime.now().add(Duration(seconds: o.trialDays * o.dayLengthSeconds)).toIso8601String())}),
              style: TextStyle(fontSize: 13, color: muted)),
          const SizedBox(height: 10),
          ChoiceTile(
            selected: _method == 'wallet',
            icon: Icons.account_balance_wallet_rounded,
            title: t('biz.wallet'),
            body: t('biz.walletBody', {'asset': o.asset}),
            onTap: () => setState(() => _method = 'wallet'),
          ),
          if (o.allowedMethods.contains('card'))
            ChoiceTile(
              selected: _method == 'card',
              icon: Icons.credit_card_rounded,
              title: t('biz.cardMethod'),
              body: t('biz.cardMethodBody'),
              onTap: () => setState(() => _method = 'card'),
            ),
          if (_method == 'card')
            usable.isEmpty
                ? Text(t('biz.noCards', {'asset': o.asset}), style: TextStyle(fontSize: 12, color: muted))
                : Column(children: [
                    for (final c in usable)
                      ChoiceTile(
                        selected: _cardId == c.id,
                        title: c.label ?? c.scheme.toUpperCase(),
                        trailing: Text('•••• ${c.last4}', textDirection: TextDirection.ltr),
                        onTap: () => setState(() => _cardId = c.id),
                      ),
                  ]),
          if (_error != null) ...[const SizedBox(height: 10), ErrorBanner(_error!)],
          const SizedBox(height: 14),
          GradientButton(
            key: const Key('offer-trial'),
            label: t('biz.offer.startTrial'),
            icon: Icons.card_giftcard_rounded,
            loading: _busy,
            onPressed: !ready || _busy ? null : () => _startTrial(o),
          ),
        ] else if (o.action == 'subscribe' || o.action == 'pay') ...[
          if (_error != null) ...[ErrorBanner(_error!), const SizedBox(height: 10)],
          GradientButton(
            key: const Key('offer-subscribe'),
            label: o.action == 'pay'
                ? t('biz.pay.pay', {'amount': money(o.dunning?.amountDue ?? o.amount, asset: o.asset)})
                : t('biz.offer.subscribe', {'amount': money(o.amount, asset: o.asset)}),
            icon: Icons.lock_rounded,
            loading: _busy,
            onPressed: _busy ? null : _checkout,
          ),
        ] else if (running)
          OutlinedButton.icon(
            key: const Key('offer-manage'),
            onPressed: () => context.go(o.subscriberLinked ? '/subscriptions/${o.id}' : '/subscriptions'),
            icon: const Icon(Icons.settings_rounded),
            label: Text(t('biz.offer.manage')),
          ),
      ],
    );
  }
}
