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

const _running = {'trialing', 'active', 'past_due', 'incomplete'};

/// `/subscriptions` — what the person pays businesses for on a schedule (M06, P6.11).
///
/// What each costs, how often, and what happens next. Each opens its own screen
/// to cancel it, keep it after all, or pay it another way — on the phone that
/// is in the app, where the web hands over to the hosted subscription page.
class SubscriptionsScreen extends ConsumerWidget {
  const SubscriptionsScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final subs = ref.watch(mySubscriptionsProvider);
    final heading = TextStyle(fontSize: 11, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted);
    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/home')),
        title: Text(t('biz.subs.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.5,
        child: SafeArea(
          child: RefreshIndicator(
            onRefresh: () async => ref.invalidate(mySubscriptionsProvider),
            child: ListView(
              physics: const AlwaysScrollableScrollPhysics(),
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
              children: [
                Text(t('biz.subs.intro'), style: TextStyle(fontSize: 13, color: muted)),
                const SizedBox(height: 16),
                ...subs.when(
                  loading: () => [const Padding(padding: EdgeInsets.all(40), child: Center(child: CircularProgressIndicator()))],
                  error: (e, _) => [LoadFailed(message: bizError(t, e), onRetry: () => ref.invalidate(mySubscriptionsProvider))],
                  data: (rows) {
                    if (rows.isEmpty) {
                      return [EmptyState(icon: Icons.autorenew_rounded, title: t('biz.subs.empty'), body: t('biz.subs.emptyBody'))];
                    }
                    final running = rows.where((r) => _running.contains(r.status)).toList();
                    final ended = rows.where((r) => !_running.contains(r.status)).toList();
                    return [
                      if (running.isNotEmpty) ...[
                        Text(t('biz.subs.running').toUpperCase(), style: heading),
                        const SizedBox(height: 8),
                        for (final r in running) SubscriptionRow(r: r),
                        const SizedBox(height: 16),
                      ],
                      if (ended.isNotEmpty) ...[
                        Text(t('biz.subs.ended').toUpperCase(), style: heading),
                        const SizedBox(height: 8),
                        for (final r in ended) SubscriptionRow(r: r),
                      ],
                    ];
                  },
                ),
                const SizedBox(height: 20),
                OutlinedButton.icon(
                  key: const Key('saved-businesses'),
                  onPressed: () => context.go('/saved-businesses'),
                  icon: const Icon(Icons.storefront_outlined),
                  label: Text(t('biz.saved.title')),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class SubscriptionRow extends ConsumerWidget {
  const SubscriptionRow({super.key, required this.r});
  final MySubscription r;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final next = nextLine(context, t, r);
    return Card(
      elevation: 0,
      margin: const EdgeInsets.only(bottom: 8),
      color: Theme.of(context).colorScheme.surface.withValues(alpha: 0.7),
      child: InkWell(
        key: Key('subscription-${r.id}'),
        borderRadius: BorderRadius.circular(12),
        onTap: () => context.go('/subscriptions/${r.id}'),
        child: Padding(
          padding: const EdgeInsets.all(12),
          child: Row(children: [
            Icon(r.status == 'past_due' ? Icons.warning_amber_rounded : Icons.autorenew_rounded,
                color: r.status == 'past_due' ? Theme.of(context).colorScheme.error : null),
            const SizedBox(width: 12),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text('${r.plan.name} · ${r.merchant.name}', style: const TextStyle(fontWeight: FontWeight.w700)),
                Text('${money(r.amount, asset: r.asset)} ${everyText(t, r.plan.interval, r.plan.intervalCount)}',
                    style: TextStyle(fontSize: 12, color: muted)),
                if (next != null)
                  Text(next, style: TextStyle(fontSize: 12, color: r.status == 'past_due' ? Theme.of(context).colorScheme.error : muted)),
              ]),
            ),
            SubscriptionStatusChip(r.status),
          ]),
        ),
      ),
    );
  }
}

/// What happens next, in a line — the same rules as the web list.
String? nextLine(BuildContext context, Translator t, MySubscription r) {
  if (r.status == 'canceled' || r.status == 'incomplete_expired') {
    return r.endedAt == null ? null : t('biz.subs.endedOn', {'date': fmtDate(context, r.endedAt)});
  }
  if (r.cancelAtPeriodEnd) {
    final at = r.status == 'trialing' ? r.trialEnd : r.currentPeriodEnd;
    return at == null ? null : t('biz.subs.endsOn', {'date': fmtDate(context, at)});
  }
  final up = r.upcoming;
  if (up != null && up.retry) {
    return t('biz.subs.retry', {'amount': money(up.amount, asset: r.asset), 'date': fmtDate(context, up.at, time: true)});
  }
  if (r.status == 'past_due') return t('biz.subs.overdue', {'amount': money(r.dunning?.amountDue ?? r.amount, asset: r.asset)});
  if (r.status == 'trialing' && r.trialEnd != null) {
    return up != null
        ? t('biz.subs.trialThen', {'date': fmtDate(context, r.trialEnd), 'amount': money(up.amount, asset: r.asset)})
        : t('biz.subs.trialEnds', {'date': fmtDate(context, r.trialEnd)});
  }
  if (up != null) return t('biz.subs.next', {'amount': money(up.amount, asset: r.asset), 'date': fmtDate(context, up.at)});
  return null;
}
