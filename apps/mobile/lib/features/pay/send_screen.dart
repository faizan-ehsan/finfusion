import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/money_repo.dart';
import '../../core/payments_models.dart';
import '../../core/payments_repo.dart';
import '../../widgets/common.dart';
import '../../widgets/step_up_sheet.dart';
import '../../widgets/ui_kit.dart';
import 'pay_widgets.dart';

/// `/pay/send` — send money (mobile screen 19).
///
/// ## Three steps, one decision each
///
/// Who, how much, then confirm. Collapsing them onto one form fits on a desktop
/// and does not fit on a phone with a keyboard up — and it puts the amount field
/// and the send button on screen together, which is how a half-typed figure gets
/// sent.
///
/// The confirm step is not a formality. It is the only place the *name* behind a
/// handle is shown next to the amount, and it exists because a mistyped @tag
/// becomes an irreversible payment. Accepting `?to=` from the QR scanner skips
/// straight to the amount, but never past the confirm.
class SendScreen extends ConsumerStatefulWidget {
  const SendScreen({super.key, this.initialHandle});

  /// Prefilled by the scanner and the Pay hub's recent row.
  final String? initialHandle;

  @override
  ConsumerState<SendScreen> createState() => _SendScreenState();
}

enum _Step { who, amount, confirm, sent }

class _SendScreenState extends ConsumerState<SendScreen> {
  final _amount = TextEditingController();
  final _note = TextEditingController();

  _Step _step = _Step.who;
  ResolvedRecipient? _recipient;
  String _handle = '';
  // USD only for now: M03 moves money between wallets of the same asset, and an
  // asset picker here would offer conversions the send endpoint does not do.
  final String _asset = 'USD';
  String? _error;
  bool _busy = false;
  bool _stepUpNeeded = false;
  Payment? _sent;

  /// Minted once per attempt, not per retry.
  ///
  /// A fresh key on every tap would make a network retry a *second payment*,
  /// which is the exact failure the header exists to prevent. It is cleared only
  /// when the amount or recipient changes — a different payment deserves a
  /// different key.
  String? _idemKey;

  @override
  void initState() {
    super.initState();
    final h = widget.initialHandle;
    if (h != null && h.isNotEmpty) _prefill(h);
  }

  @override
  void dispose() {
    _amount.dispose();
    _note.dispose();
    super.dispose();
  }

  Future<void> _prefill(String handle) async {
    try {
      final r = await ref.read(paymentsRepoProvider).resolve(handle);
      if (!mounted) return;
      setState(() {
        _recipient = r;
        _handle = handle;
        _step = _Step.amount;
      });
    } catch (_) {
      // A scanned code that resolves to nobody drops the user on the picker
      // rather than an error screen — they can still type the handle.
    }
  }

  bool get _amountValid {
    final v = _amount.text.trim();
    if (!RegExp(r'^\d+(\.\d{1,2})?$').hasMatch(v)) return false;
    return double.parse(v) > 0;
  }

  Future<void> _send() async {
    if (_recipient == null) return;
    setState(() {
      _busy = true;
      _error = null;
      _stepUpNeeded = false;
    });
    _idemKey ??= newIdempotencyKey('p2p');
    try {
      final payment = await ref.read(paymentsRepoProvider).send(
            to: _handle,
            asset: _asset,
            amount: _amount.text.trim(),
            note: _note.text.trim(),
            idempotencyKey: _idemKey!,
          );
      if (!mounted) return;
      // Money moved, so the balance and every feed are stale.
      ref.invalidate(walletsProvider);
      ref.invalidate(activityProvider);
      ref.invalidate(contactsProvider);
      setState(() {
        _sent = payment;
        _step = _Step.sent;
        _busy = false;
      });
    } catch (e) {
      if (!mounted) return;
      final code = e is DioException
          ? (e.response?.data is Map ? (e.response!.data['error']?['code'] as String?) : null)
          : null;
      setState(() {
        if (code == 'step_up_required') {
          _stepUpNeeded = true;
        } else {
          _error = apiErrorMessage(e);
        }
        _busy = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final wallets = ref.watch(walletsProvider);

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(
          onPressed: () {
            // Back steps through the flow before leaving it — on a phone the
            // system back gesture is the main way people correct a wrong tap,
            // and dumping them out of the whole flow loses the amount they typed.
            if (_step == _Step.confirm) {
              setState(() => _step = _Step.amount);
            } else if (_step == _Step.amount) {
              setState(() => _step = _Step.who);
            } else {
              context.go('/pay');
            }
          },
        ),
        title: Text(t('mp.send.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.7,
        child: SafeArea(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
            children: [
              _Progress(step: _step),
              const SizedBox(height: 20),
              if (_error != null) ...[ErrorBanner(_error!), const SizedBox(height: 12)],

              switch (_step) {
                _Step.who => RecipientPicker(
                    onScan: () => context.go('/pay/scan?next=/pay/send'),
                    onPick: (r, h) => setState(() {
                      _recipient = r;
                      _handle = h;
                      _idemKey = null;
                      _step = _Step.amount;
                    }),
                  ),
                _Step.amount => _AmountStep(
                    recipient: _recipient!,
                    handle: _handle,
                    amount: _amount,
                    note: _note,
                    asset: _asset,
                    available: wallets.asData?.value.wallets
                        .where((w) => w.asset == _asset)
                        .map((w) => w.available)
                        .firstOrNull,
                    valid: _amountValid,
                    muted: muted,
                    onChange: () => setState(() => _idemKey = null),
                    onChangeRecipient: () => setState(() => _step = _Step.who),
                    onNext: () => setState(() => _step = _Step.confirm),
                  ),
                _Step.confirm => _ConfirmStep(
                    recipient: _recipient!,
                    handle: _handle,
                    amount: _amount.text.trim(),
                    note: _note.text.trim(),
                    asset: _asset,
                    busy: _busy,
                    stepUpNeeded: _stepUpNeeded,
                    muted: muted,
                    onEdit: () => setState(() => _step = _Step.amount),
                    onSend: _send,
                    onVerify: () async {
                      // Completes the step-up in place and retries the send
                      // (P5.11) — it used to route to TOTP *enrolment*.
                      final ok = await showStepUpSheet(context, ref,
                          reason: t('mp.send.stepUp', {'asset': _asset, 'amount': _amount.text.trim(), 'name': _recipient!.displayName}));
                      if (ok) await _send();
                    },
                  ),
                _Step.sent => _SentStep(
                    payment: _sent!,
                    recipient: _recipient!,
                    muted: muted,
                  ),
              },
            ],
          ),
        ),
      ),
    );
  }
}

class _Progress extends StatelessWidget {
  const _Progress({required this.step});
  final _Step step;

  @override
  Widget build(BuildContext context) {
    final primary = Theme.of(context).colorScheme.primary;
    final index = step == _Step.sent ? 2 : _Step.values.indexOf(step);
    return Row(
      children: [
        for (var i = 0; i < 3; i++) ...[
          Expanded(
            child: Container(
              height: 3,
              decoration: BoxDecoration(
                color: i <= index ? primary : primary.withValues(alpha: 0.15),
                borderRadius: BorderRadius.circular(999),
              ),
            ),
          ),
          if (i != 2) const SizedBox(width: 6),
        ],
      ],
    );
  }
}

class _AmountStep extends ConsumerWidget {
  const _AmountStep({
    required this.recipient,
    required this.handle,
    required this.amount,
    required this.note,
    required this.asset,
    required this.available,
    required this.valid,
    required this.muted,
    required this.onChange,
    required this.onChangeRecipient,
    required this.onNext,
  });

  final ResolvedRecipient recipient;
  final String handle, asset;
  final TextEditingController amount, note;
  final String? available;
  final bool valid;
  final Color? muted;
  final VoidCallback onChange, onChangeRecipient, onNext;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    return FadeInColumn(children: [
      GlassCard(
        padding: const EdgeInsets.all(14),
        child: Row(children: [
          Avatar(recipient.displayName),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(recipient.displayName, style: const TextStyle(fontWeight: FontWeight.w700)),
                Text(recipient.tag == null ? handle : '@${recipient.tag}',
                    style: TextStyle(fontSize: 12, color: muted)),
              ],
            ),
          ),
          TextButton(onPressed: onChangeRecipient, child: Text(t('mp.send.change'))),
        ]),
      ),
      const SizedBox(height: 20),
      GlassField(
        controller: amount,
        label: t('mp.send.howMuch'),
        icon: Icons.attach_money_rounded,
        keyboardType: const TextInputType.numberWithOptions(decimal: true),
        onChanged: (_) => onChange(),
      ),
      if (available != null) ...[
        const SizedBox(height: 6),
        Text(t('mp.send.available', {'amount': available, 'asset': asset}), style: TextStyle(fontSize: 12, color: muted)),
      ],
      const SizedBox(height: 16),
      GlassField(
        controller: note,
        label: t('mp.send.note'),
        icon: Icons.chat_bubble_outline_rounded,
        onChanged: (_) => onChange(),
      ),
      const SizedBox(height: 6),
      Text(t('mp.send.noteHint'), style: TextStyle(fontSize: 11, color: muted)),
      const SizedBox(height: 24),
      GradientButton(label: t('mp.send.review'), icon: Icons.arrow_forward_rounded, onPressed: valid ? onNext : null),
    ]);
  }
}

class _ConfirmStep extends ConsumerWidget {
  const _ConfirmStep({
    required this.recipient,
    required this.handle,
    required this.amount,
    required this.note,
    required this.asset,
    required this.busy,
    required this.stepUpNeeded,
    required this.muted,
    required this.onEdit,
    required this.onSend,
    required this.onVerify,
  });

  final ResolvedRecipient recipient;
  final String handle, amount, note, asset;
  final bool busy, stepUpNeeded;
  final Color? muted;
  final VoidCallback onEdit, onSend, onVerify;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    return FadeInColumn(children: [
      GlassCard(
        child: Column(children: [
          Money(amount, asset, size: 34),
          const SizedBox(height: 10),
          Text(t('mp.send.to'), style: TextStyle(fontSize: 12, color: muted)),
          const SizedBox(height: 2),
          Text(recipient.displayName,
              style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w700)),
          Text(recipient.tag == null ? handle : '@${recipient.tag}',
              style: TextStyle(fontSize: 12, color: muted)),
          if (note.isNotEmpty) ...[
            const SizedBox(height: 14),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: Theme.of(context).colorScheme.primary.withValues(alpha: 0.06),
                borderRadius: BorderRadius.circular(12),
              ),
              child: Text('“$note”', textAlign: TextAlign.center, style: const TextStyle(fontSize: 13)),
            ),
          ],
        ]),
      ),
      const SizedBox(height: 12),
      Center(child: TextButton(onPressed: onEdit, child: Text(t('mp.send.edit')))),

      if (stepUpNeeded) ...[
        const SizedBox(height: 8),
        GlassCard(
          padding: const EdgeInsets.all(16),
          child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Icon(Icons.verified_user_rounded, size: 20, color: Theme.of(context).colorScheme.primary),
            const SizedBox(width: 12),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(t('mp.send.confirmYou'), style: const TextStyle(fontWeight: FontWeight.w700)),
                const SizedBox(height: 4),
                // Saying *why* it is asked now turns a hurdle into a
                // safeguard — and a user who understands the prompt is far less
                // likely to clear it reflexively when a phisher triggers one.
                Text(
                  t('mp.send.whyStepUp', {'name': recipient.displayName}),
                  style: TextStyle(fontSize: 12, color: muted),
                ),
                const SizedBox(height: 10),
                GradientButton(
                  label: t('mp.send.verify'),
                  height: 44,
                  onPressed: onVerify,
                ),
              ]),
            ),
          ]),
        ),
      ],

      const SizedBox(height: 20),
      GradientButton(
        label: t('mp.send.submit', {'amount': amount, 'asset': asset}),
        icon: Icons.arrow_upward_rounded,
        loading: busy,
        onPressed: busy ? null : onSend,
      ),
      const SizedBox(height: 10),
      Text(
        t('mp.send.instant'),
        textAlign: TextAlign.center,
        style: TextStyle(fontSize: 11, color: muted),
      ),
    ]);
  }
}

class _SentStep extends ConsumerWidget {
  const _SentStep({required this.payment, required this.recipient, required this.muted});
  final Payment payment;
  final ResolvedRecipient recipient;
  final Color? muted;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final green = Theme.of(context).brightness == Brightness.dark
        ? const Color(0xFF34D399)
        : const Color(0xFF059669);
    return FadeInColumn(children: [
      const SizedBox(height: 20),
      Center(
        child: Container(
          width: 76,
          height: 76,
          decoration: BoxDecoration(shape: BoxShape.circle, color: green.withValues(alpha: 0.14)),
          child: Icon(Icons.check_rounded, size: 40, color: green),
        ),
      ),
      const SizedBox(height: 18),
      Center(child: Text(t('mp.send.sent'), style: TextStyle(fontSize: 26, fontWeight: FontWeight.w800, color: green))),
      const SizedBox(height: 4),
      Center(
        child: Text(t('mp.send.sentLine', {'amount': payment.amount, 'asset': payment.asset, 'name': recipient.displayName}),
            style: TextStyle(color: muted)),
      ),
      const SizedBox(height: 28),
      GradientButton(
        label: t('mp.send.receipt'),
        icon: Icons.receipt_long_rounded,
        onPressed: () => context.go('/activity/${payment.id}'),
      ),
      const SizedBox(height: 10),
      TextButton(onPressed: () => context.go('/pay'), child: Text(t('mp.send.backToPay'))),
    ]);
  }
}
