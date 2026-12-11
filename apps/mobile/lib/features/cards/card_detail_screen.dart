import 'dart:async';

import 'package:dio/dio.dart' show DioException;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/card_models.dart' as api;
import '../../core/cards_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/payments_repo.dart' show newIdempotencyKey;
import '../../widgets/common.dart';
import '../../widgets/step_up_sheet.dart';
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';
import 'card_widgets.dart';

/// How long a revealed PAN stays on screen.
const _revealSeconds = 60;

/// `/cards/:id` — card detail (mobile screen 36).
///
/// Reveal behind a biometric step-up, freeze, transactions, delivery, the
/// simulated purchase that makes the whole lifecycle demonstrable, and the
/// mocked wallet provisioning the screens doc asks for.
class CardDetailScreen extends ConsumerStatefulWidget {
  const CardDetailScreen({super.key, required this.id});

  final String id;

  @override
  ConsumerState<CardDetailScreen> createState() => _CardDetailScreenState();
}

class _CardDetailScreenState extends ConsumerState<CardDetailScreen> {
  Map<String, dynamic>? _secrets;
  int _left = _revealSeconds;
  Timer? _tick;
  bool _revealing = false;
  String? _error;

  /// The reason a step-up is being asked for, or null. Set from the server's
  /// refusal, never guessed at by the client.
  String? _stepUpFor;

  /// What to retry once the step-up lands — the reveal, or adding to a wallet.
  VoidCallback? _afterStepUp;

  /// Optimistic freeze (P5.11): the badge flips at once, and comes back if the
  /// server refuses. Display only — the network checks the server's status.
  String? _optimisticStatus;

  @override
  void dispose() {
    _tick?.cancel();
    super.dispose();
  }

  /// Starts the auto-hide.
  ///
  /// A revealed card number left on a screen is a card number on a screen — on a
  /// desk, in a shared photo, in the app switcher's thumbnail. Sixty seconds is
  /// long enough to type it into a checkout and short enough that walking away
  /// does not leave it there.
  void _holdSecrets(Map<String, dynamic> s) {
    _tick?.cancel();
    setState(() {
      _secrets = s;
      _left = _revealSeconds;
    });
    _tick = Timer.periodic(const Duration(seconds: 1), (timer) {
      if (!mounted) return timer.cancel();
      setState(() => _left--);
      if (_left <= 0) {
        timer.cancel();
        setState(() => _secrets = null);
      }
    });
  }

  /// Asks for the number, and asks the *server* whether that is allowed.
  ///
  /// `POST /cards/:id/reveal` carries `@RequiresStepUp()`. The first version of
  /// this method showed a confirmation dialog and, on "yes", called the endpoint
  /// with the same unelevated token — which the guard refuses. That is not a
  /// step-up; it is a question the client answers on the server's behalf, and
  /// every reveal would have failed with a generic error.
  ///
  /// So the request goes first and the refusal is read: `step_up_required` puts
  /// the real prompt on screen, with the card named in it, and one button into
  /// the factor screen.
  Future<void> _reveal(String last4) async {
    final t = ref.read(tProvider);
    setState(() {
      _revealing = true;
      _error = null;
      _stepUpFor = null;
    });
    try {
      // The fingerprint first (P5.11): the screens doc asks for a *biometric*
      // reveal, and it answers a different question from the server's factor —
      // who is holding the phone right now. See `BiometricGate`.
      final here = await ref
          .read(biometricGateProvider)
          .confirm(t('cards.revealStepUp', {'last4': last4}));
      if (!here) {
        if (mounted) setState(() => _error = t('cards.biometricCancelled'));
        return;
      }
      _holdSecrets(await ref.read(cardsRepoProvider).reveal(widget.id));
    } catch (e) {
      if (!mounted) return;
      if (isStepUp(e)) {
        setState(() {
          _stepUpFor = t('cards.revealStepUp', {'last4': last4});
          _afterStepUp = () => _reveal(last4);
        });
      } else {
        setState(() => _error = t('cards.revealFailed'));
      }
    } finally {
      if (mounted) setState(() => _revealing = false);
    }
  }

  /// Copies a secret and says so, inline, where the user is already looking.
  Future<void> _copy(String label, String value) async {
    final t = ref.read(tProvider);
    await Clipboard.setData(ClipboardData(text: value));
    if (!mounted) return;
    ScaffoldMessenger.of(context)
        .showSnackBar(SnackBar(content: Text(t('cards.copied', {'label': label}))));
  }

  /// Freeze or unfreeze, optimistically.
  Future<void> _setFrozen(String id, bool frozen) async {
    setState(() {
      _optimisticStatus = frozen ? 'frozen' : 'active';
      _error = null;
    });
    try {
      await ref.read(cardsRepoProvider).freeze(id, frozen);
      ref
        ..invalidate(cardDetailProvider(widget.id))
        ..invalidate(cardsProvider);
    } catch (e) {
      if (mounted) setState(() => _error = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _optimisticStatus = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final detail = ref.watch(cardDetailProvider(widget.id));

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/cards')),
        title: Text(detail.valueOrNull?.card.label ?? t('cards.detailTitle')),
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
                  onRetry: () => ref.invalidate(cardDetailProvider(widget.id)),
                ),
              ),
            ),
            data: (d) {
              final card = d.card;
              final frozen = (_optimisticStatus ?? card.status) == 'frozen';

              return RefreshIndicator(
                onRefresh: () async => ref.invalidate(cardDetailProvider(widget.id)),
                child: ListView(
                  padding: const EdgeInsets.fromLTRB(20, 8, 20, 40),
                  physics: const AlwaysScrollableScrollPhysics(),
                  children: [
                    CardArt(card: card, t: t, dimmed: frozen || card.singleUseConsumed),

                    if (frozen) ...[
                      const SizedBox(height: 12),
                      _Note(icon: Icons.ac_unit_rounded, text: t('cards.frozenBanner')),
                    ],
                    if (card.singleUseConsumed) ...[
                      const SizedBox(height: 12),
                      _Note(icon: Icons.lock_rounded, text: t('cards.consumedBanner')),
                    ],

                    const SizedBox(height: 14),
                    Wrap(spacing: 10, runSpacing: 10, children: [
                      OutlinedButton.icon(
                        onPressed: _optimisticStatus != null
                            ? null
                            : () => _setFrozen(card.id, !frozen),
                        icon: Icon(frozen ? Icons.lock_open_rounded : Icons.ac_unit_rounded),
                        label: Text(frozen ? t('cards.unfreeze') : t('cards.freeze')),
                      ),
                      OutlinedButton.icon(
                        onPressed: () => context.go('/cards/${card.id}/controls'),
                        icon: const Icon(Icons.tune_rounded),
                        label: Text(t('cards.controls')),
                      ),
                      if (card.type == 'physical')
                        OutlinedButton.icon(
                          onPressed: () => context.go('/cards/${card.id}/order'),
                          icon: const Icon(Icons.local_shipping_rounded),
                          label: Text(t('cards.orderTitle')),
                        ),
                    ]),

                    if (_error != null) ...[
                      const SizedBox(height: 12),
                      ErrorBanner(_error!),
                    ],
                    if (_stepUpFor != null) ...[
                      const SizedBox(height: 12),
                      StepUpPrompt(
                        reason: _stepUpFor!,
                        t: t,
                        onVerified: () {
                          final retry = _afterStepUp;
                          setState(() {
                            _stepUpFor = null;
                            _afterStepUp = null;
                          });
                          retry?.call();
                        },
                      ),
                    ],

                    // --- Secrets ---------------------------------------------
                    const SizedBox(height: 18),
                    GlassCard(
                      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                        Row(children: [
                          Expanded(
                            child: Text(
                              t('cards.number'),
                              style: TextStyle(fontSize: 11, letterSpacing: 1, color: muted),
                            ),
                          ),
                          if (_secrets == null)
                            TextButton.icon(
                              onPressed: _revealing ? null : () => _reveal(card.last4),
                              icon: const Icon(Icons.visibility_rounded, size: 18),
                              label: Text(t('cards.reveal')),
                            )
                          else
                            IconButton(
                              onPressed: () =>
                                  _copy(t('cards.number'), _secrets!['pan'] as String),
                              icon: const Icon(Icons.copy_rounded, size: 18),
                              tooltip: t('cards.number'),
                            ),
                        ]),
                        const SizedBox(height: 4),
                        Directionality(
                          textDirection: TextDirection.ltr,
                          child: SelectableText(
                            _secrets == null
                                ? '••••  ••••  ••••  ${card.last4}'
                                : formatPan(_secrets!['pan'] as String),
                            style: const TextStyle(
                              fontSize: 18,
                              fontFeatures: [FontFeature.tabularFigures()],
                              letterSpacing: 1.2,
                            ),
                          ),
                        ),
                        if (_secrets != null) ...[
                          const SizedBox(height: 10),
                          Row(children: [
                            Expanded(
                              child: _Field(
                                label: t('cards.cvv'),
                                value: _secrets!['cvv'] as String,
                              ),
                            ),
                            Expanded(
                              child: _Field(
                                label: t('cards.expiry'),
                                value: expiryLabel(card.expMonth, card.expYear),
                              ),
                            ),
                          ]),
                          const SizedBox(height: 8),
                          Row(children: [
                            Icon(Icons.timer_outlined, size: 14, color: muted),
                            const SizedBox(width: 6),
                            Text(t('cards.hidesIn', {'seconds': '$_left'}),
                                style: TextStyle(fontSize: 12, color: muted)),
                          ]),
                        ],
                      ]),
                    ),

                    // --- Apple Pay / Google Pay (P5.11) ------------------------
                    const SizedBox(height: 18),
                    _WalletSection(
                      card: card,
                      tokens: d.walletTokens,
                      t: t,
                      onStepUp: (reason, retry) => setState(() {
                        _stepUpFor = reason;
                        _afterStepUp = retry;
                      }),
                    ),

                    // --- A simulated purchase --------------------------------
                    if (!frozen && !card.singleUseConsumed && card.status == 'active') ...[
                      const SizedBox(height: 18),
                      _TryPurchase(card: card, t: t),
                    ],

                    // --- Delivery --------------------------------------------
                    if (d.physicalOrder != null) ...[
                      const SizedBox(height: 18),
                      GlassCard(child: DeliveryTracker(order: d.physicalOrder!, t: t)),
                    ],

                    // --- Transactions ----------------------------------------
                    const SizedBox(height: 22),
                    Text(t('cards.transactions').toUpperCase(),
                        style: TextStyle(
                            fontSize: 11,
                            letterSpacing: 1.1,
                            fontWeight: FontWeight.w700,
                            color: muted)),
                    const SizedBox(height: 8),
                    if (d.transactions.isEmpty)
                      EmptyState(
                        icon: Icons.receipt_long_rounded,
                        title: t('cards.noTransactions'),
                        body: t('cards.noTransactionsBody'),
                      )
                    else
                      for (final tx in d.transactions)
                        _TxRow(
                          tx: tx,
                          asset: card.asset,
                          muted: muted,
                          t: t,
                          // The row opens the transaction (P5.11): M05 §2's
                          // "transaction detail (auth→capture status, refund)".
                          onTap: () => context.go('/cards/${card.id}/transactions/${tx.id}'),
                        ),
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

class _Note extends StatelessWidget {
  const _Note({required this.icon, required this.text});
  final IconData icon;
  final String text;

  @override
  Widget build(BuildContext context) => GlassCard(
        child: Row(children: [
          Icon(icon, size: 18),
          const SizedBox(width: 10),
          Expanded(child: Text(text, style: const TextStyle(fontSize: 13))),
        ]),
      );
}

class _Field extends StatelessWidget {
  const _Field({required this.label, required this.value});
  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text(label.toUpperCase(), style: TextStyle(fontSize: 10, letterSpacing: 1, color: muted)),
      Directionality(
        textDirection: TextDirection.ltr,
        child: SelectableText(
          value,
          style: const TextStyle(fontSize: 15, fontFeatures: [FontFeature.tabularFigures()]),
        ),
      ),
    ]);
  }
}

class _TxRow extends StatelessWidget {
  const _TxRow({
    required this.tx,
    required this.asset,
    required this.muted,
    required this.t,
    required this.onTap,
  });

  final api.CardTransaction tx;
  final String asset;
  final Color? muted;
  final Translator t;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final declined = tx.status == 'declined';
    final wallet = walletLabel(tx.wallet);
    final returned = [
      if ((double.tryParse(tx.refunded) ?? 0) > 0) '${t('cards.txRefunded')} ${tx.refunded}',
      if ((double.tryParse(tx.disputed) ?? 0) > 0) '${t('cards.txDisputed')} ${tx.disputed}',
    ];
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Semantics(
        button: true,
        label: '${t('cards.txOpen')}: ${tx.merchantName}',
        child: InkWell(
          borderRadius: BorderRadius.circular(16),
          onTap: onTap,
          child: GlassCard(
            child: Row(children: [
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Row(children: [
                    Flexible(
                      child: Text(tx.merchantName,
                          style: const TextStyle(fontWeight: FontWeight.w600),
                          overflow: TextOverflow.ellipsis),
                    ),
                    if (wallet != null) ...[
                      const SizedBox(width: 6),
                      Icon(Icons.phone_iphone_rounded, size: 14, color: muted),
                      Text(wallet, style: TextStyle(fontSize: 11, color: muted)),
                    ],
                  ]),
                  Text(
                    [tx.declineReason ?? tx.status.replaceAll('_', ' '), ...returned].join(' · '),
                    style: TextStyle(fontSize: 12, color: muted),
                    overflow: TextOverflow.ellipsis,
                  ),
                ]),
              ),
              Text(
                money(tx.amount, asset: asset),
                style: TextStyle(
                  fontWeight: FontWeight.w700,
                  decoration: declined ? TextDecoration.lineThrough : null,
                  color: declined ? muted : null,
                ),
              ),
              const SizedBox(width: 4),
              Icon(Icons.chevron_right_rounded, size: 18, color: muted),
            ]),
          ),
        ),
      ),
    );
  }
}

/// `apple_pay` → "Apple Pay". Brand names are not translated.
String? walletLabel(String? wallet) => switch (wallet) {
      'apple_pay' => 'Apple Pay',
      'google_pay' => 'Google Pay',
      _ => null,
    };

/// Apple Pay / Google Pay on the card (P5.11).
///
/// The screens doc asks for "add to Apple/Google Pay (mock)", and until P5.11
/// this was a button that showed "added" and did nothing. "Mock" means the
/// *provider* is simulated: the token is real — a row the network accepts,
/// that the card's freeze and limits apply to, and that can be removed without
/// touching the card. "Tap to pay" proves that on screen.
class _WalletSection extends ConsumerStatefulWidget {
  const _WalletSection({
    required this.card,
    required this.tokens,
    required this.t,
    required this.onStepUp,
  });

  final api.Card card;
  final List<api.WalletToken> tokens;
  final Translator t;

  /// Hands a step-up request to the screen, which owns the prompt.
  final void Function(String reason, VoidCallback retry) onStepUp;

  @override
  ConsumerState<_WalletSection> createState() => _WalletSectionState();
}

class _WalletSectionState extends ConsumerState<_WalletSection> {
  String? _wallet;
  final _device = TextEditingController();
  bool _busy = false;
  String? _error;
  String? _done;
  String _tapKey = newIdempotencyKey('card-tap');

  @override
  void dispose() {
    _device.dispose();
    super.dispose();
  }

  Future<void> _add() async {
    final t = widget.t;
    final wallet = _wallet;
    final device = _device.text.trim();
    if (wallet == null || device.isEmpty) return;
    setState(() {
      _busy = true;
      _error = null;
      _done = null;
    });
    try {
      // A fingerprint before a new way to spend the card appears on a phone —
      // the same local check the reveal makes.
      final here = await ref.read(biometricGateProvider).confirm(
            t('cards.walletStepUp', {'last4': widget.card.last4, 'wallet': walletLabel(wallet)}),
          );
      if (!here) {
        if (mounted) setState(() => _error = t('cards.biometricCancelled'));
        return;
      }
      final tk = await ref
          .read(cardsRepoProvider)
          .provisionWallet(widget.card.id, wallet: wallet, deviceName: device);
      ref.invalidate(cardDetailProvider(widget.card.id));
      if (mounted) {
        setState(() {
          _done = t('cards.walletAdded', {'wallet': tk.walletName, 'device': tk.deviceName});
          _wallet = null;
          _device.clear();
        });
      }
    } catch (e) {
      if (!mounted) return;
      if (isStepUp(e)) {
        widget.onStepUp(
          t('cards.walletStepUp', {'last4': widget.card.last4, 'wallet': walletLabel(wallet)}),
          _add,
        );
      } else {
        setState(() => _error = apiErrorMessage(e));
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _remove(api.WalletToken tk) async {
    setState(() => _busy = true);
    try {
      await ref.read(cardsRepoProvider).removeWallet(widget.card.id, tk.id);
      ref.invalidate(cardDetailProvider(widget.card.id));
      if (mounted) setState(() => _done = widget.t('cards.walletRemoved'));
    } catch (e) {
      if (mounted) setState(() => _error = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _tap(api.WalletToken tk) async {
    final t = widget.t;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final r = await ref.read(cardsRepoProvider).tap(
            widget.card.id,
            tk.id,
            merchantId: 'mrc-daily-grocer',
            amount: '4.20',
            idempotencyKey: _tapKey,
          );
      _tapKey = newIdempotencyKey('card-tap');
      ref.invalidate(cardDetailProvider(widget.card.id));
      if (mounted) {
        setState(() => _done = t('cards.walletTapped', {'amount': '${r.amount} ${r.asset}', 'wallet': tk.walletName}));
      }
    } catch (e) {
      if (e is DioException && e.response != null) _tapKey = newIdempotencyKey('card-tap');
      if (mounted) setState(() => _error = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = widget.t;
    final card = widget.card;
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final active = widget.tokens.where((tk) => tk.status == 'active').toList();
    final blocked = card.type == 'disposable'
        ? t('cards.walletSingleUse')
        : card.status != 'active'
            ? t('cards.walletFrozen')
            : null;

    return GlassCard(
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text(t('cards.walletTitle'), style: const TextStyle(fontWeight: FontWeight.w700)),
        Text(t('cards.walletBody'), style: TextStyle(fontSize: 12, color: muted)),
        const SizedBox(height: 10),
        if (active.isEmpty)
          Text(t('cards.walletNone'), style: TextStyle(fontSize: 13, color: muted))
        else
          for (final tk in active)
            Padding(
              padding: const EdgeInsets.only(bottom: 6),
              child: Row(children: [
                const Icon(Icons.phone_iphone_rounded, size: 20),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Text(tk.walletName, style: const TextStyle(fontWeight: FontWeight.w600)),
                    Text(t('cards.walletDevice', {'device': tk.deviceName, 'last4': tk.dpanLast4}),
                        style: TextStyle(fontSize: 12, color: muted)),
                  ]),
                ),
                if (card.status == 'active')
                  IconButton(
                    tooltip: t('cards.walletTap'),
                    onPressed: _busy ? null : () => _tap(tk),
                    icon: const Icon(Icons.contactless_rounded),
                  ),
                IconButton(
                  tooltip: t('cards.walletRemove'),
                  onPressed: _busy ? null : () => _remove(tk),
                  icon: const Icon(Icons.delete_outline_rounded),
                ),
              ]),
            ),
        const SizedBox(height: 6),
        if (blocked != null)
          Text(blocked, style: TextStyle(fontSize: 12, color: muted))
        else ...[
          Wrap(spacing: 8, runSpacing: 8, children: [
            for (final w in const ['apple_pay', 'google_pay'])
              ChoiceChip(
                label: Text(w == 'apple_pay' ? t('cards.addApplePay') : t('cards.addGooglePay')),
                selected: _wallet == w,
                onSelected: (on) => setState(() => _wallet = on ? w : null),
              ),
          ]),
          if (_wallet != null) ...[
            const SizedBox(height: 10),
            TextField(
              key: const Key('wallet-device'),
              controller: _device,
              maxLength: 60,
              decoration: InputDecoration(
                labelText: t('cards.deviceName'),
                hintText: t('cards.deviceNamePlaceholder'),
                isDense: true,
              ),
              onChanged: (_) => setState(() {}),
            ),
            GradientButton(
              label: t('cards.walletAdd'),
              icon: Icons.add_card_rounded,
              height: 46,
              loading: _busy,
              onPressed: _busy || _device.text.trim().isEmpty ? null : _add,
            ),
          ],
        ],
        if (_error != null) ...[const SizedBox(height: 10), ErrorBanner(_error!)],
        if (_done != null) ...[
          const SizedBox(height: 10),
          Semantics(
            liveRegion: true,
            child: Row(children: [
              const Icon(Icons.check_circle_rounded, size: 18, color: Colors.green),
              const SizedBox(width: 8),
              Expanded(child: Text(_done!, style: const TextStyle(fontSize: 13))),
            ]),
          ),
        ],
      ]),
    );
  }
}

/// The simulated purchase.
///
/// The only way to exercise an authorization without a merchant application,
/// which is M06. It lives on the card rather than on a separate screen because a
/// purchase happens *to a card*, and putting it anywhere else would mean
/// choosing a card twice.
class _TryPurchase extends ConsumerStatefulWidget {
  const _TryPurchase({required this.card, required this.t});

  final api.Card card;
  final Translator t;

  @override
  ConsumerState<_TryPurchase> createState() => _TryPurchaseState();
}

class _TryPurchaseState extends ConsumerState<_TryPurchase> {
  String _merchantId = '';
  String _channel = 'online';
  final _amount = TextEditingController(text: '42.50');
  bool _busy = false;
  String? _error;
  String? _approved;

  /// The `Idempotency-Key` for the purchase being attempted.
  ///
  /// Kept across a transport failure — the first request may have reached the
  /// server, so a re-tap must replay it rather than hold the money a second
  /// time — and replaced as soon as the server gives any answer, because the
  /// next tap is then a new purchase (and possibly a different amount, which
  /// under the old key would be refused as a reused key).
  String _idem = newIdempotencyKey('card-auth');

  @override
  void dispose() {
    _amount.dispose();
    super.dispose();
  }

  Future<void> _pay() async {
    final t = widget.t;
    setState(() {
      _busy = true;
      _error = null;
      _approved = null;
    });
    try {
      final res = await ref.read(cardsRepoProvider).authorize(
            token: widget.card.networkToken,
            merchantId: _merchantId,
            amount: _amount.text.trim(),
            asset: widget.card.asset,
            channel: _channel,
            idempotencyKey: _idem,
          );
      _idem = newIdempotencyKey('card-auth');

      if (res.status == 'pending_3ds' && res.challengeId != null) {
        // A challenge takes over the screen; an approval stays here.
        if (!mounted) return;
        context.go(
          Uri(path: '/cards/3ds', queryParameters: {
            'challengeId': res.challengeId!,
            'authorizationId': res.authorizationId,
            'cardId': widget.card.id,
            'merchant': res.merchantName,
            'amount': res.amount,
            'asset': res.asset,
            if (res.expiresAt != null) 'expiresAt': res.expiresAt!,
            if (res.demoCode != null) 'demo': res.demoCode!,
          }).toString(),
        );
        return;
      }

      ref.invalidate(cardDetailProvider(widget.card.id));
      if (mounted) {
        setState(() => _approved = t('cards.purchaseApproved', {
              'amount': '${res.amount} ${res.asset}',
              'merchant': res.merchantName,
            }));
      }
    } catch (e) {
      // The server answered (a decline, a control, a validation error): that is
      // final for this purchase, so the next tap gets a fresh key. No response
      // at all: keep the key, so a re-tap replays instead of moving money twice.
      if (e is DioException && e.response != null) _idem = newIdempotencyKey('card-auth');
      if (mounted) setState(() => _error = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = widget.t;
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final merchants = ref.watch(simMerchantsProvider).valueOrNull ?? const [];
    if (merchants.isNotEmpty && _merchantId.isEmpty) _merchantId = merchants.first.id;

    return GlassCard(
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text(t('cards.tryPurchase'), style: const TextStyle(fontWeight: FontWeight.w700)),
        Text(t('cards.tryPurchaseBody'), style: TextStyle(fontSize: 12, color: muted)),
        const SizedBox(height: 12),
        DropdownButtonFormField<String>(
          initialValue: _merchantId.isEmpty ? null : _merchantId,
          isExpanded: true,
          decoration: InputDecoration(labelText: t('cards.merchant'), isDense: true),
          items: [
            for (final m in merchants)
              DropdownMenuItem(
                value: m.id,
                child: Text(m.name, overflow: TextOverflow.ellipsis),
              ),
          ],
          onChanged: (v) => setState(() => _merchantId = v ?? ''),
        ),
        const SizedBox(height: 10),
        Row(children: [
          Expanded(
            child: TextField(
              controller: _amount,
              keyboardType: const TextInputType.numberWithOptions(decimal: true),
              decoration: InputDecoration(labelText: t('cards.amount'), isDense: true),
            ),
          ),
          const SizedBox(width: 10),
          Expanded(
            // `isExpanded`, because half a 360dp row is not enough for
            // "Contactless" plus a dropdown arrow. Without it the internal Row
            // sizes to its content and overflows — 12 pixels on a Medium Phone
            // API 35 emulator, and more in Urdu.
            //
            // Found by `integration_test/cards_test.dart` on a device. Nothing
            // in `flutter analyze`, `flutter test` or a wide-viewport preview
            // would have said a word: an overflow is a *layout* fact, and it
            // only exists once something has a real width.
            child: DropdownButtonFormField<String>(
              initialValue: _channel,
              isExpanded: true,
              decoration: InputDecoration(labelText: t('cards.channel'), isDense: true),
              items: [
                for (final c in const ['online', 'pos', 'atm', 'contactless'])
                  DropdownMenuItem(
                    value: c,
                    child: Text(t('cards.channel${_cap(c)}'), overflow: TextOverflow.ellipsis),
                  ),
              ],
              onChanged: (v) => setState(() => _channel = v!),
            ),
          ),
        ]),
        if (_error != null) ...[const SizedBox(height: 10), ErrorBanner(_error!)],
        if (_approved != null) ...[
          const SizedBox(height: 10),
          Row(children: [
            const Icon(Icons.check_circle_rounded, size: 18, color: Colors.green),
            const SizedBox(width: 8),
            Expanded(child: Text(_approved!, style: const TextStyle(fontSize: 13))),
          ]),
        ],
        const SizedBox(height: 12),
        GradientButton(
          label: t('cards.pay'),
          icon: Icons.shopping_bag_rounded,
          onPressed: _busy || _merchantId.isEmpty ? null : _pay,
        ),
      ]),
    );
  }
}

String _cap(String s) => s[0].toUpperCase() + s.substring(1);
