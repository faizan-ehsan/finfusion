import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/cards_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';

/// `/cards/3ds` — the 3-D Secure challenge (mobile screen 39).
///
/// ## The challenge is identified by the route, not by a store
///
/// The card detail screen pushes here with the challenge id and what is being
/// approved. That means the screen survives a restart, can be opened from a push
/// notification — which the screens doc says is how it usually arrives — and
/// holds no state that could go stale.
///
/// It also means the *display* values come from the query string. That is safe
/// because they are display only: the verification is `challengeId` + `code`
/// against the server, which holds the real amount and merchant. A tampered
/// query string changes what the screen says, not what is approved.
class ThreeDsScreen extends ConsumerStatefulWidget {
  const ThreeDsScreen({
    super.key,
    required this.challengeId,
    required this.cardId,
    required this.merchant,
    required this.amount,
    required this.asset,
    required this.expiresAt,
    this.demoCode,
    this.authorizationId,
    this.returnTo,
  });

  final String? challengeId;

  /// Where to go once the check is answered, when it was raised by paying a
  /// business (P6.11): the checkout, which then finishes the payment. A card's
  /// own purchase returns to the card, as before.
  final String? returnTo;

  /// The purchase, so "send a new code" can reissue (P5.11). Present when the
  /// screen was opened from a purchase, a transaction or a push.
  final String? authorizationId;
  final String cardId;
  final String merchant;
  final String amount;
  final String asset;
  final String? expiresAt;
  final String? demoCode;

  @override
  ConsumerState<ThreeDsScreen> createState() => _ThreeDsScreenState();
}

/// `denied` — the check failed or ran out. `declined` — the cardholder said
/// "that was not me" (P5.11), which deserves different words from a failure.
enum _Stage { challenge, verifying, approved, denied, declined }

class _ThreeDsScreenState extends ConsumerState<ThreeDsScreen> {
  final _code = TextEditingController();
  _Stage _stage = _Stage.challenge;
  String? _error;
  Timer? _tick;
  int _left = 0;

  /// The live challenge, its code and expiry. State rather than widget fields,
  /// because "send a new code" replaces all three: the old challenge is
  /// superseded and only the new id can approve (P5.11).
  String? _challengeId;
  String? _demoCode;
  String? _notice;
  bool _reissuing = false;

  @override
  void initState() {
    super.initState();
    _challengeId = widget.challengeId;
    _demoCode = widget.demoCode;
    // Opened from a push: no code travelled with it, by design.
    if (widget.challengeId != null && widget.demoCode == null) {
      _notice = ref.read(tProvider)('cards.3dsFromPush');
    }
    _startCountdown(widget.expiresAt);
  }

  void _startCountdown(String? expiresAt) {
    _tick?.cancel();
    final expiry = DateTime.tryParse(expiresAt ?? '');
    if (expiry == null) return;
    _left = expiry.difference(DateTime.now()).inSeconds;
    _tick = Timer.periodic(const Duration(seconds: 1), (timer) {
      if (!mounted) return timer.cancel();
      setState(() => _left--);
      if (_left <= 0) timer.cancel();
    });
  }

  Future<void> _reissue() async {
    final t = ref.read(tProvider);
    setState(() {
      _reissuing = true;
      _error = null;
    });
    try {
      final r = await ref.read(cardsRepoProvider).reissueChallenge(widget.authorizationId!);
      if (!mounted) return;
      setState(() {
        _challengeId = r.challengeId ?? _challengeId;
        _demoCode = r.demoCode;
        _notice = t('cards.3dsNewCodeSent');
        _code.clear();
      });
      _startCountdown(r.expiresAt);
    } catch (e) {
      if (mounted) setState(() => _error = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _reissuing = false);
    }
  }

  Future<void> _deny() async {
    setState(() {
      _stage = _Stage.verifying;
      _error = null;
    });
    try {
      await ref.read(cardsRepoProvider).denyThreeDs(_challengeId!);
      if (widget.cardId.isNotEmpty) ref.invalidate(cardDetailProvider(widget.cardId));
      if (!mounted) return;
      setState(() => _stage = _Stage.declined);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _stage = _Stage.denied;
        _error = apiErrorMessage(e);
      });
    }
  }

  @override
  void dispose() {
    _tick?.cancel();
    _code.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    final t = ref.read(tProvider);
    setState(() {
      _stage = _Stage.verifying;
      _error = null;
    });
    try {
      await ref.read(cardsRepoProvider).verifyThreeDs(_challengeId!, _code.text.trim());
      ref
        ..invalidate(cardDetailProvider(widget.cardId))
        ..invalidate(cardsProvider);
      if (!mounted) return;
      setState(() => _stage = _Stage.approved);
      // Long enough to read the confirmation, short enough not to strand
      // someone on a screen with nothing left to do.
      await Future<void>.delayed(const Duration(milliseconds: 2200));
      if (mounted) context.go(widget.returnTo ?? '/cards/${widget.cardId}');
    } catch (e) {
      if (!mounted) return;
      final message = apiErrorMessage(e);
      // A wrong code is recoverable — stay on the challenge so they can try
      // again. Anything else has ended the authorization.
      final recoverable = RegExp('not right|code', caseSensitive: false).hasMatch(message) &&
          !RegExp('newer code', caseSensitive: false).hasMatch(message);
      setState(() {
        _stage = recoverable ? _Stage.challenge : _Stage.denied;
        _error = recoverable ? t('cards.3dsWrongCode') : message;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final back = widget.returnTo ?? (widget.cardId.isEmpty ? '/cards' : '/cards/${widget.cardId}');

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go(back)),
        title: Text(t('cards.3dsTitle')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.6,
        child: SafeArea(
          child: _challengeId == null
              // An empty state, not a crash and not a blank page — someone will
              // reach this screen from a stale notification.
              ? Center(
                  child: Padding(
                    padding: const EdgeInsets.all(32),
                    child: EmptyState(
                      icon: Icons.verified_user_outlined,
                      title: t('cards.3dsNoChallenge'),
                      body: t('cards.3dsNoChallengeBody'),
                    ),
                  ),
                )
              : ListView(
                  padding: const EdgeInsets.fromLTRB(20, 24, 20, 40),
                  children: [
                    Icon(
                      switch (_stage) {
                        _Stage.approved => Icons.check_circle_rounded,
                        _Stage.denied => Icons.cancel_rounded,
                        _Stage.declined => Icons.remove_moderator_rounded,
                        _ => Icons.shield_rounded,
                      },
                      size: 48,
                      color: switch (_stage) {
                        _Stage.approved => Colors.green,
                        _Stage.denied || _Stage.declined => Theme.of(context).colorScheme.error,
                        _ => Theme.of(context).colorScheme.primary,
                      },
                    ),
                    const SizedBox(height: 16),
                    Center(
                      child: Text(
                        money(widget.amount, asset: widget.asset),
                        style: const TextStyle(fontSize: 26, fontWeight: FontWeight.w800),
                      ),
                    ),
                    const SizedBox(height: 6),
                    Center(
                      child: Text(
                        t('cards.3dsBody', {'merchant': widget.merchant}),
                        textAlign: TextAlign.center,
                        style: TextStyle(fontSize: 13, color: muted),
                      ),
                    ),

                    if (_stage == _Stage.approved) ...[
                      const SizedBox(height: 18),
                      Center(
                        child: Text(t('cards.3dsApproved'),
                            style: const TextStyle(fontWeight: FontWeight.w700)),
                      ),
                    ] else if (_stage == _Stage.declined) ...[
                      const SizedBox(height: 18),
                      Center(
                        child: Text(t('cards.3dsDeniedByYou'),
                            style: const TextStyle(fontWeight: FontWeight.w700)),
                      ),
                      const SizedBox(height: 6),
                      Text(t('cards.3dsDeniedByYouBody'),
                          textAlign: TextAlign.center, style: TextStyle(fontSize: 13, color: muted)),
                      const SizedBox(height: 18),
                      GradientButton(
                        label: t('action.done'),
                        icon: Icons.check_rounded,
                        onPressed: () => context.go(back),
                      ),
                    ] else if (_stage == _Stage.denied) ...[
                      const SizedBox(height: 18),
                      Center(
                        child: Text(t('cards.3dsDenied'),
                            style: const TextStyle(fontWeight: FontWeight.w700)),
                      ),
                      if (_error != null) ...[const SizedBox(height: 12), ErrorBanner(_error!)],
                      const SizedBox(height: 18),
                      GradientButton(
                        label: t('action.done'),
                        icon: Icons.check_rounded,
                        onPressed: () => context.go(back),
                      ),
                    ] else ...[
                      const SizedBox(height: 22),
                      TextField(
                        controller: _code,
                        keyboardType: TextInputType.number,
                        maxLength: 6,
                        textAlign: TextAlign.center,
                        style: const TextStyle(
                          fontSize: 24,
                          letterSpacing: 8,
                          fontFeatures: [FontFeature.tabularFigures()],
                        ),
                        decoration: InputDecoration(labelText: t('cards.3dsCode')),
                        onChanged: (_) => setState(() {}),
                      ),

                      // The sandbox affordance, labelled as one. Hiding it would
                      // make the demo impossible; unlabelling it would make a
                      // reader think real codes appear on screen.
                      if (_demoCode != null)
                        Center(
                          child: Text(
                            t('cards.3dsDemoCode', {'code': _demoCode!}),
                            style: TextStyle(fontSize: 12, color: muted),
                          ),
                        ),
                      if (_notice != null)
                        Padding(
                          padding: const EdgeInsets.only(top: 4),
                          child: Center(
                            child: Text(_notice!,
                                textAlign: TextAlign.center, style: TextStyle(fontSize: 12, color: muted)),
                          ),
                        ),
                      if (widget.authorizationId != null && _left > 0)
                        Center(
                          child: TextButton.icon(
                            key: const Key('3ds-new-code'),
                            onPressed: _reissuing || _stage == _Stage.verifying ? null : _reissue,
                            icon: const Icon(Icons.refresh_rounded, size: 18),
                            label: Text(_demoCode == null ? t('cards.3dsGetCode') : t('cards.3dsNewCode')),
                          ),
                        ),
                      if (_left > 0)
                        Center(
                          child: Text(
                            t('cards.3dsExpiresIn', {'seconds': '$_left'}),
                            style: TextStyle(fontSize: 12, color: muted),
                          ),
                        ),

                      if (_error != null) ...[const SizedBox(height: 12), ErrorBanner(_error!)],

                      const SizedBox(height: 18),
                      GradientButton(
                        label: t('cards.3dsApprove'),
                        icon: Icons.lock_open_rounded,
                        onPressed: _stage == _Stage.verifying || _code.text.trim().length != 6
                            ? null
                            : _submit,
                      ),
                      const SizedBox(height: 10),
                      // "This was not me" where Cancel was. Cancel was
                      // ambiguous — cancel the check, or the purchase? — and
                      // the answer was neither: the purchase stayed one correct
                      // code from approval until it expired. Leaving is the
                      // back button's job.
                      OutlinedButton.icon(
                        key: const Key('3ds-deny'),
                        onPressed: _stage == _Stage.verifying ? null : _deny,
                        icon: Icon(Icons.block_rounded, color: Theme.of(context).colorScheme.error),
                        label: Text(t('cards.3dsDeny'),
                            style: TextStyle(color: Theme.of(context).colorScheme.error)),
                      ),
                    ],
                  ],
                ),
        ),
      ),
    );
  }
}
