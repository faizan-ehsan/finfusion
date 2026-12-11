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
import 'subscriptions_screen.dart' show nextLine;

/// `/subscriptions/:id` — one subscription, managed in the app (M06, P6.11).
///
/// Cancel (it runs to the end of what was paid for; a trial ends without a
/// charge; a past-due one ends now), keep it after all, or pay it from another
/// method — which lets the business charge that method later, so the service
/// asks for a step-up and the sheet completes it in place before retrying.
class SubscriptionScreen extends ConsumerStatefulWidget {
  const SubscriptionScreen({super.key, required this.id});
  final String id;

  @override
  ConsumerState<SubscriptionScreen> createState() => _SubscriptionScreenState();
}

class _SubscriptionScreenState extends ConsumerState<SubscriptionScreen> {
  bool _busy = false;
  bool _changing = false;
  String _method = 'wallet';
  String? _cardId;
  String? _error;
  String? _notice;

  Future<void> _run(Future<void> Function() action, {String? stepUpReason, String? done}) async {
    final t = ref.read(tProvider);
    setState(() {
      _busy = true;
      _error = null;
      _notice = null;
    });
    try {
      await action();
      ref
        ..invalidate(mySubscriptionProvider(widget.id))
        ..invalidate(mySubscriptionsProvider);
      if (mounted && done != null) setState(() => _notice = done);
    } catch (e) {
      if (stepUpReason != null && isStepUpRequired(e) && mounted) {
        final ok = await showStepUpSheet(context, ref, reason: stepUpReason);
        if (ok && mounted) {
          setState(() => _busy = false);
          return _run(action, done: done);
        }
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
    final sub = ref.watch(mySubscriptionProvider(widget.id));
    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/subscriptions')),
        title: Text(t('biz.subs.one')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.5,
        child: SafeArea(
          child: sub.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(child: LoadFailed(message: t('biz.subs.notFound'), onRetry: () => ref.invalidate(mySubscriptionProvider(widget.id)))),
            data: (s) => _body(context, t, s),
          ),
        ),
      ),
    );
  }

  Widget _body(BuildContext context, Translator t, MySubscriptionDetail s) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final running = s.status == 'trialing' || s.status == 'active' || s.status == 'past_due';
    final row = MySubscription.fromJson(_rowJson(s));
    final next = nextLine(context, t, row);
    final pm = s.paymentMethod;
    final repo = ref.read(merchantRepoProvider);

    return ListView(
      padding: const EdgeInsets.fromLTRB(20, 8, 20, 40),
      children: [
        GlassCard(
          child: Column(children: [
            Text(s.merchant.name, style: TextStyle(fontSize: 13, color: muted)),
            const SizedBox(height: 4),
            Text(s.plan.name, style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w800)),
            const SizedBox(height: 4),
            Text('${money(s.amount, asset: s.asset)} ${everyText(t, s.plan.interval, s.plan.intervalCount)}'),
            const SizedBox(height: 8),
            SubscriptionStatusChip(s.status),
            if (next != null) ...[
              const SizedBox(height: 6),
              Text(next, textAlign: TextAlign.center, style: TextStyle(fontSize: 13, color: s.status == 'past_due' ? Theme.of(context).colorScheme.error : muted)),
            ],
          ]),
        ),
        const SizedBox(height: 12),
        GlassCard(
          child: Column(children: [
            _Fact(t('biz.subs.paidWith'),
                pm == null ? '—' : pm.method == 'wallet' ? t('biz.wallet') : t('biz.card', {'last4': pm.card?.last4 ?? '????'})),
            if (s.currentPeriodEnd != null) _Fact(t('biz.subs.periodEnds'), fmtDate(context, s.currentPeriodEnd)),
            _Fact(t('biz.subs.since'), fmtDate(context, s.createdAt)),
          ]),
        ),
        if (s.status == 'past_due' && s.dunning?.lastFailure != null) ...[
          const SizedBox(height: 8),
          ErrorBanner(bizFailureText(t, s.dunning!.lastFailure)),
        ],
        const SizedBox(height: 16),
        if (running && !s.cancelAtPeriodEnd)
          OutlinedButton.icon(
            key: const Key('cancel-subscription'),
            onPressed: _busy ? null : () => _confirmCancel(context, t, s),
            icon: const Icon(Icons.cancel_outlined),
            label: Text(t('biz.subs.cancel')),
          ),
        if (running && s.cancelAtPeriodEnd)
          GradientButton(
            key: const Key('resume-subscription'),
            label: t('biz.subs.resume'),
            icon: Icons.replay_rounded,
            loading: _busy,
            onPressed: _busy ? null : () => _run(() => repo.resumeSubscription(s.id), done: t('biz.subs.resumed')),
          ),
        if (running && !_changing) ...[
          const SizedBox(height: 8),
          TextButton.icon(
            key: const Key('change-method'),
            onPressed: _busy ? null : () => setState(() => _changing = true),
            icon: const Icon(Icons.swap_horiz_rounded),
            label: Text(t('biz.subs.changeMethod')),
          ),
        ],
        if (running && _changing) _methodPicker(context, t, s),
        if (_notice != null) Semantics(liveRegion: true, child: Padding(padding: const EdgeInsets.only(top: 10), child: Text(_notice!))),
        if (_error != null) ...[const SizedBox(height: 10), ErrorBanner(_error!)],
      ],
    );
  }

  Widget _methodPicker(BuildContext context, Translator t, MySubscriptionDetail s) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final cards = ref.watch(cardsProvider);
    final usable = cards.value?.where((c) => c.status == 'active' && c.asset == s.asset && c.type != 'disposable').toList() ?? [];
    final ready = _method == 'wallet' || (_cardId != null && usable.any((c) => c.id == _cardId));
    return GlassCard(
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text(t('biz.subs.chargeWith'), style: const TextStyle(fontWeight: FontWeight.w700)),
        const SizedBox(height: 8),
        ChoiceTile(
          selected: _method == 'wallet',
          icon: Icons.account_balance_wallet_rounded,
          title: t('biz.wallet'),
          body: t('biz.walletBody', {'asset': s.asset}),
          onTap: () => setState(() => _method = 'wallet'),
        ),
        ChoiceTile(
          selected: _method == 'card',
          icon: Icons.credit_card_rounded,
          title: t('biz.cardMethod'),
          body: t('biz.cardMethodBody'),
          onTap: () => setState(() => _method = 'card'),
        ),
        if (_method == 'card')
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
        const SizedBox(height: 8),
        GradientButton(
          key: const Key('save-method'),
          label: t('biz.subs.saveMethod'),
          icon: Icons.check_rounded,
          loading: _busy,
          onPressed: !ready || _busy
              ? null
              : () => _run(
                    () async {
                      await ref.read(merchantRepoProvider).changeSubscriptionMethod(s.id, method: _method, cardId: _method == 'card' ? _cardId : null);
                      if (mounted) setState(() => _changing = false);
                    },
                    stepUpReason: t('biz.subs.stepUp', {'name': s.merchant.name}),
                    done: t('biz.subs.methodSaved'),
                  ),
        ),
        TextButton(onPressed: _busy ? null : () => setState(() => _changing = false), child: Text(t('action.cancel'))),
      ]),
    );
  }

  Future<void> _confirmCancel(BuildContext context, Translator t, MySubscriptionDetail s) async {
    final pastDue = s.status == 'past_due';
    final sure = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text(t('biz.subs.cancelTitle', {'plan': s.plan.name})),
        content: Text(pastDue
            ? t('biz.subs.cancelNow')
            : t('biz.subs.cancelAtEnd', {'date': fmtDate(context, s.status == 'trialing' ? s.trialEnd : s.currentPeriodEnd)})),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: Text(t('biz.subs.keep'))),
          DialogAction(key: const Key('confirm-cancel'), danger: true, onPressed: () => Navigator.pop(c, true), label: t('biz.subs.cancel')),
        ],
      ),
    );
    if (sure != true) return;
    await _run(() => ref.read(merchantRepoProvider).cancelSubscription(s.id), done: t('biz.subs.canceled'));
  }
}

/// The detail as a list row, so the list's "what happens next" line is computed once, one way.
Map<String, dynamic> _rowJson(MySubscriptionDetail s) => {
      'id': s.id,
      'status': s.status,
      'plan': {'id': s.plan.id, 'name': s.plan.name, 'interval': s.plan.interval, 'intervalCount': s.plan.intervalCount, 'amount': s.plan.amount},
      'quantity': s.quantity,
      'asset': s.asset,
      'amount': s.amount,
      'trialEnd': s.trialEnd,
      'currentPeriodStart': s.currentPeriodStart,
      'currentPeriodEnd': s.currentPeriodEnd,
      'cancelAtPeriodEnd': s.cancelAtPeriodEnd,
      'canceledAt': s.canceledAt,
      'endedAt': s.endedAt,
      'endedReason': s.endedReason,
      'upcoming': s.upcoming == null ? null : {'at': s.upcoming!.at, 'amount': s.upcoming!.amount, 'retry': s.upcoming!.retry},
      'dunning': s.dunning == null
          ? null
          : {
              'amountDue': s.dunning!.amountDue,
              'attempts': s.dunning!.attempts,
              'nextRetryAt': s.dunning!.nextRetryAt,
              'lastFailure': s.dunning!.lastFailure == null ? null : {'code': s.dunning!.lastFailure!.code, 'message': s.dunning!.lastFailure!.message},
            },
      'url': s.url,
      'createdAt': s.createdAt,
      'merchant': {'id': s.merchant.id, 'name': s.merchant.name},
    };

class _Fact extends StatelessWidget {
  const _Fact(this.label, this.value);
  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(children: [
        Expanded(child: Text(label, style: TextStyle(fontSize: 13, color: muted))),
        Text(value, style: const TextStyle(fontWeight: FontWeight.w600)),
      ]),
    );
  }
}
