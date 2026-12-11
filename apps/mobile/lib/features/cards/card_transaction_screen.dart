import 'package:dio/dio.dart' show DioException;
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/card_models.dart' as api;
import '../../core/cards_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/payments_repo.dart' show newIdempotencyKey;
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';
import 'card_detail_screen.dart' show walletLabel;

/// `/cards/:id/transactions/:txId` — one card purchase (P5.11).
///
/// M05 §2 lists it — "Transaction detail (auth→capture status, refund)" — and
/// until P5.11 there was nothing behind a transaction row. It shows the
/// purchase, what was taken, refunded and disputed, the step-by-step timeline
/// from the card's append-only audit trail, and — while M06 has not given
/// merchants an app — the sandbox merchant's buttons, so P05's acceptance walk
/// ("capture → refund → chargeback, each visible in-app") can be walked here.
class CardTransactionScreen extends ConsumerStatefulWidget {
  const CardTransactionScreen({super.key, required this.cardId, required this.authorizationId});

  final String cardId;
  final String authorizationId;

  @override
  ConsumerState<CardTransactionScreen> createState() => _CardTransactionScreenState();
}

class _CardTransactionScreenState extends ConsumerState<CardTransactionScreen> {
  bool _busy = false;
  String? _error;
  String? _done;

  /// One key per merchant action, kept across a transport failure so a re-tap
  /// replays rather than moving money twice — the contract `CardsRepo` states.
  final Map<String, String> _keys = {};
  String _key(String action) => _keys.putIfAbsent(action, () => newIdempotencyKey('card-$action'));

  ({String cardId, String authorizationId}) get _k =>
      (cardId: widget.cardId, authorizationId: widget.authorizationId);

  Future<void> _act(String action, Future<void> Function(String key) run) async {
    final t = ref.read(tProvider);
    setState(() {
      _busy = true;
      _error = null;
      _done = null;
    });
    try {
      await run(_key(action));
      _keys.remove(action);
      ref
        ..invalidate(cardTransactionProvider(_k))
        ..invalidate(cardDetailProvider(widget.cardId));
      if (mounted) setState(() => _done = t('cards.actionDone'));
    } catch (e) {
      // An answer from the server ends this attempt; no answer keeps the key.
      if (e is DioException && e.response != null) _keys.remove(action);
      if (mounted) setState(() => _error = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final detail = ref.watch(cardTransactionProvider(_k));
    final repo = ref.read(cardsRepoProvider);

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/cards/${widget.cardId}')),
        title: Text(t('cards.txTitle')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.6,
        child: SafeArea(
          child: detail.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(
              child: Padding(
                padding: const EdgeInsets.all(24),
                child: LoadFailed(
                  message: apiErrorMessage(e),
                  onRetry: () => ref.invalidate(cardTransactionProvider(_k)),
                ),
              ),
            ),
            data: (d) {
              final tx = d.transaction;
              final open = tx.status == 'approved' || tx.status == 'partially_captured';
              final returnable = d.captures.where((c) => (double.tryParse(c.returnable) ?? 0) > 0).toList();
              final wallet = walletLabel(tx.wallet);

              return RefreshIndicator(
                onRefresh: () async => ref.invalidate(cardTransactionProvider(_k)),
                child: ListView(
                  padding: const EdgeInsets.fromLTRB(20, 8, 20, 40),
                  physics: const AlwaysScrollableScrollPhysics(),
                  children: [
                    GlassCard(
                      child: Column(children: [
                        Text(tx.merchantName, style: TextStyle(fontSize: 13, color: muted)),
                        const SizedBox(height: 4),
                        Text(
                          money(tx.amount, asset: d.asset),
                          style: TextStyle(
                            fontSize: 28,
                            fontWeight: FontWeight.w800,
                            decoration: tx.status == 'declined' ? TextDecoration.lineThrough : null,
                          ),
                        ),
                        const SizedBox(height: 6),
                        Chip(label: Text(tx.status.replaceAll('_', ' '))),
                        if (tx.declineReason != null)
                          Text(tx.declineReason!,
                              textAlign: TextAlign.center,
                              style: TextStyle(color: Theme.of(context).colorScheme.error, fontSize: 13)),
                      ]),
                    ),
                    const SizedBox(height: 12),
                    GlassCard(
                      child: Column(children: [
                        _Fact(t('cards.txAuthorized'), money(tx.amount, asset: d.asset)),
                        _Fact(t('cards.txCaptured'), money(tx.captured, asset: d.asset)),
                        _Fact(t('cards.txRefunded'), money(tx.refunded, asset: d.asset)),
                        _Fact(t('cards.txDisputed'), money(tx.disputed, asset: d.asset)),
                        _Fact(
                          t('cards.txChannel'),
                          [t('cards.channel${tx.channel[0].toUpperCase()}${tx.channel.substring(1)}'), if (wallet != null) wallet]
                              .join(' · '),
                        ),
                        _Fact(t('cards.txCountry'), tx.merchantCountry),
                      ]),
                    ),

                    if (tx.status == 'pending_3ds' && d.challengeId != null) ...[
                      const SizedBox(height: 12),
                      GradientButton(
                        label: t('cards.completeCheck'),
                        icon: Icons.shield_rounded,
                        onPressed: () => context.go(Uri(path: '/cards/3ds', queryParameters: {
                          'challengeId': d.challengeId!,
                          'authorizationId': tx.id,
                          'cardId': widget.cardId,
                          'merchant': tx.merchantName,
                          'amount': tx.amount,
                          'asset': d.asset,
                        }).toString()),
                      ),
                    ],

                    const SizedBox(height: 22),
                    Text(t('cards.txTimeline').toUpperCase(),
                        style: TextStyle(
                            fontSize: 11, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted)),
                    const SizedBox(height: 8),
                    GlassCard(
                      child: Column(children: [
                        for (final step in d.timeline) _Step(step: step, asset: d.asset, t: t, muted: muted),
                      ]),
                    ),

                    if (open || returnable.isNotEmpty) ...[
                      const SizedBox(height: 22),
                      GlassCard(
                        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                          Text(t('cards.merchantActions'), style: const TextStyle(fontWeight: FontWeight.w700)),
                          Text(t('cards.merchantActionsBody'), style: TextStyle(fontSize: 12, color: muted)),
                          const SizedBox(height: 10),
                          if (open)
                            Wrap(spacing: 8, runSpacing: 8, children: [
                              FilledButton.icon(
                                onPressed: _busy ? null : () => _act('capture', (k) => repo.capture(tx.id, idempotencyKey: k)),
                                icon: const Icon(Icons.payments_rounded),
                                label: Text(t('cards.capture')),
                              ),
                              OutlinedButton.icon(
                                onPressed: _busy
                                    ? null
                                    : () => _act('void', (k) => repo.voidAuthorization(tx.id, idempotencyKey: k)),
                                icon: const Icon(Icons.undo_rounded),
                                label: Text(t('cards.void')),
                              ),
                            ]),
                          for (final c in returnable) ...[
                            const SizedBox(height: 10),
                            Text(t('cards.txReturnable', {'amount': money(c.returnable, asset: d.asset)}),
                                style: TextStyle(fontSize: 12, color: muted)),
                            const SizedBox(height: 6),
                            Wrap(spacing: 8, runSpacing: 8, children: [
                              OutlinedButton.icon(
                                onPressed: _busy
                                    ? null
                                    : () => _act('refund-${c.id}',
                                        (k) => repo.refund(c.id, reason: t('cards.refundReasonDefault'), idempotencyKey: k)),
                                icon: const Icon(Icons.south_west_rounded),
                                label: Text(t('cards.refund')),
                              ),
                              OutlinedButton.icon(
                                onPressed: _busy
                                    ? null
                                    : () => _act(
                                        'chargeback-${c.id}',
                                        // 13.1 — merchandise/services not received,
                                        // matching the default wording.
                                        (k) => repo.chargeback(c.id,
                                            reasonCode: '13.1',
                                            reason: t('cards.chargebackReasonDefault'),
                                            idempotencyKey: k)),
                                icon: const Icon(Icons.gavel_rounded),
                                label: Text(t('cards.chargeback')),
                              ),
                            ]),
                          ],
                        ]),
                      ),
                    ],

                    if (_error != null) ...[const SizedBox(height: 12), ErrorBanner(_error!)],
                    if (_done != null) ...[
                      const SizedBox(height: 12),
                      Semantics(
                        liveRegion: true,
                        child: Row(children: [
                          const Icon(Icons.check_circle_rounded, size: 18, color: Colors.green),
                          const SizedBox(width: 8),
                          Text(_done!, style: const TextStyle(fontSize: 13)),
                        ]),
                      ),
                    ],
                  ],
                ),
              );
            },
          ),
        ),
      ),
    );
  }
}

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

/// The timeline's vocabulary: the audit row's kind, translated.
const _steps = <String, (String, IconData)>{
  'card.auth_requested': ('cards.tl.auth_requested', Icons.radio_button_unchecked_rounded),
  'card.3ds_issued': ('cards.tl.3ds_issued', Icons.shield_rounded),
  'card.auth_approved': ('cards.tl.auth_approved', Icons.check_circle_rounded),
  'card.auth_declined': ('cards.tl.auth_declined', Icons.cancel_rounded),
  'card.captured': ('cards.tl.captured', Icons.payments_rounded),
  'card.auth_voided': ('cards.tl.auth_voided', Icons.undo_rounded),
  'card.auth_expired': ('cards.tl.auth_expired', Icons.undo_rounded),
  'card.refunded': ('cards.tl.refunded', Icons.south_west_rounded),
  'card.charged_back': ('cards.tl.charged_back', Icons.gavel_rounded),
};

class _Step extends StatelessWidget {
  const _Step({required this.step, required this.asset, required this.t, required this.muted});
  final api.CardTimelineEntry step;
  final String asset;
  final Translator t;
  final Color? muted;

  @override
  Widget build(BuildContext context) {
    final known = _steps[step.kind];
    final when = DateTime.tryParse(step.at)?.toLocal();
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 6),
      child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Icon(known?.$2 ?? Icons.circle_outlined, size: 18, color: Theme.of(context).colorScheme.primary),
        const SizedBox(width: 10),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(t(known?.$1 ?? 'cards.tl.other'), style: const TextStyle(fontWeight: FontWeight.w600)),
            Text(
              [
                if (when != null)
                  '${when.year}-${_two(when.month)}-${_two(when.day)} ${_two(when.hour)}:${_two(when.minute)}',
                if (step.detail != null && step.kind != 'card.auth_requested') step.detail!,
              ].join(' · '),
              style: TextStyle(fontSize: 12, color: muted),
            ),
          ]),
        ),
        if (step.amount != null) Text(money(step.amount!, asset: asset), style: const TextStyle(fontSize: 13)),
      ]),
    );
  }
}

String _two(int n) => n.toString().padLeft(2, '0');
