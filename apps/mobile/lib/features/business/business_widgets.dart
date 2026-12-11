import 'package:dio/dio.dart' show DioException;
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/merchant_models.dart';
import '../../core/merchant_repo.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';

/// Pieces the customer's merchant-suite screens share (M06, P6.11): dates in the
/// reader's language, refusals in the reader's language, the dispute and
/// subscription status chips, and the sheet that opens a dispute — used from the
/// transaction detail (screen 14) and the disputes list, so a dispute opens the
/// same way from either.

// --- Dates ------------------------------------------------------------------------------

/// A date — and, when asked, the time — in the app's language.
///
/// `MaterialLocalizations` rather than `shortDate`: the latter prints English
/// month names whatever the language, which an Urdu screen built from the first
/// line in `t()` should not undo at the last moment.
String fmtDate(BuildContext context, String? iso, {bool time = false}) {
  final d = iso == null ? null : DateTime.tryParse(iso)?.toLocal();
  if (d == null) return '—';
  final l = MaterialLocalizations.of(context);
  final date = l.formatMediumDate(d);
  return time ? '$date · ${l.formatTimeOfDay(TimeOfDay.fromDateTime(d))}' : date;
}

// --- Refusals ------------------------------------------------------------------------------

/// The refusal codes a customer can meet on these screens, translated
/// (`biz.fail.<code>`). The same list as the web's `CHECKOUT_FAILURE_KEYS`: the
/// codes a checkout, an invoice, a subscription and a dispute actually send, in
/// the `issue` of the error's details. A code not here shows the server's own
/// words — an English reason is better than a vague translated one.
const bizFailureCodes = {
  'insufficient_funds',
  'card_declined',
  'cardholder_declined',
  'three_ds_failed',
  'three_ds_expired',
  'wrong_code',
  'service_unavailable',
  'card_network_unavailable',
  'session_processing',
  'method_not_allowed',
  'more_than_due',
  'partial_not_allowed',
  'below_minimum',
  'already_paid',
  'not_payable',
  'nothing_due',
  'subscription_ended',
  'not_startable',
  'trial_needs_setup',
  'other_subscriber',
  'single_use_card',
  'card_frozen',
  'channel_blocked',
  'mcc_blocked',
  'card_expired',
  'wrong_currency',
  'link_unavailable',
  'payment_not_succeeded',
  'dispute_window_closed',
  'already_disputed',
  'refund_in_flight',
  'exceeds_disputable',
  'resolved',
  'stale',
  'chargeback',
};

/// The issue code in an error, if it carries one this app translates.
String? bizFailureCode(Object e) {
  if (e is! DioException) return null;
  final data = e.response?.data;
  if (data is! Map || data['error'] is! Map) return null;
  final details = (data['error'] as Map)['details'];
  if (details is! List) return null;
  for (final d in details) {
    final issue = d is Map ? d['issue'] : null;
    if (issue is String && bizFailureCodes.contains(issue)) return issue;
  }
  return null;
}

/// A refusal in the reader's language when the code is known; otherwise the server's words.
String bizError(Translator t, Object e) {
  final code = bizFailureCode(e);
  return code != null ? t('biz.fail.$code') : apiErrorMessage(e);
}

/// A failure recorded on a payment or a checkout (`{ code, message }`), the same way.
String bizFailureText(Translator t, PaymentFailure? f) {
  if (f == null) return t('biz.fail.generic');
  return bizFailureCodes.contains(f.code) ? t('biz.fail.${f.code}') : (f.message ?? t('biz.fail.generic'));
}

/// True when the service asked for a fresh step-up before it would act.
bool isStepUpRequired(Object e) {
  if (e is! DioException) return false;
  final data = e.response?.data;
  return data is Map && data['error'] is Map && (data['error'] as Map)['code'] == 'step_up_required';
}

// --- Disputes ------------------------------------------------------------------------------

/// A dispute's state in the customer's words. The service names outcomes from the
/// business's side — `lost` is the business losing, so the customer was repaid —
/// and printing "lost" to the person who won would be exactly backwards.
class DisputeStateChip extends ConsumerWidget {
  const DisputeStateChip(this.state, {super.key});
  final String state;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final scheme = Theme.of(context).colorScheme;
    final (Color color, IconData icon) = switch (state) {
      'open' => (Colors.orange, Icons.schedule_rounded),
      'evidence' => (scheme.primary, Icons.forum_rounded),
      'review' => (Colors.indigo, Icons.gavel_rounded),
      'lost' => (Colors.green, Icons.check_circle_rounded),
      _ => (scheme.outline, state == 'withdrawn' ? Icons.undo_rounded : Icons.cancel_rounded),
    };
    return Chip(
      avatar: Icon(icon, size: 16, color: color),
      label: Text(t('biz.disputeState.$state'), style: TextStyle(color: color, fontWeight: FontWeight.w700, fontSize: 12)),
      side: BorderSide(color: color.withValues(alpha: 0.4)),
      backgroundColor: color.withValues(alpha: 0.08),
      visualDensity: VisualDensity.compact,
    );
  }
}

/// A reason the customer gave, in their language; a card network's code as it came.
String disputeReasonLabel(Translator t, String code) =>
    disputeReasons.contains(code) ? t('biz.reason.$code') : code;

/// A subscription's status, as a chip.
class SubscriptionStatusChip extends ConsumerWidget {
  const SubscriptionStatusChip(this.status, {super.key});
  final String status;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final scheme = Theme.of(context).colorScheme;
    final color = switch (status) {
      'active' => Colors.green,
      'trialing' => scheme.primary,
      'past_due' => scheme.error,
      _ => scheme.outline,
    };
    return Chip(
      label: Text(t('biz.subStatus.$status'), style: TextStyle(color: color, fontWeight: FontWeight.w700, fontSize: 12)),
      side: BorderSide(color: color.withValues(alpha: 0.4)),
      backgroundColor: color.withValues(alpha: 0.08),
      visualDensity: VisualDensity.compact,
    );
  }
}

/// "every month", "every 3 months" — how often a plan bills.
String everyText(Translator t, String interval, int count) {
  if (interval == 'year') return t('biz.every.year');
  return count == 1 ? t('biz.every.$interval') : t('biz.every.${interval}s', {'count': count});
}

/// Minor units of a decimal string at `scale`, or null when it is not a positive amount at that precision.
BigInt? minorOf(String raw, int scale) {
  final m = RegExp(r'^(\d{1,12})(?:\.(\d+))?$').firstMatch(raw.trim());
  if (m == null) return null;
  final frac = m.group(2) ?? '';
  if (frac.length > scale) return null;
  final v = BigInt.parse('${m.group(1)}${frac.padRight(scale, '0')}');
  return v > BigInt.zero ? v : null;
}

/// Opens a dispute on one payment; on success, goes to its thread.
Future<void> showOpenDisputeSheet(BuildContext context, BusinessPayment payment) =>
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (_) => _OpenDisputeSheet(payment: payment),
    );

class _OpenDisputeSheet extends ConsumerStatefulWidget {
  const _OpenDisputeSheet({required this.payment});
  final BusinessPayment payment;

  @override
  ConsumerState<_OpenDisputeSheet> createState() => _OpenDisputeSheetState();
}

class _OpenDisputeSheetState extends ConsumerState<_OpenDisputeSheet> {
  String _reason = 'not_received';
  final _details = TextEditingController();
  late final TextEditingController _amount = TextEditingController(text: widget.payment.disputable ?? '');
  bool _busy = false;
  bool _touched = false;
  String? _error;

  @override
  void dispose() {
    _details.dispose();
    _amount.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    final t = ref.read(tProvider);
    final p = widget.payment;
    final disputable = p.disputable ?? '0';
    final scale = disputable.contains('.') ? disputable.split('.')[1].length : 0;
    final max = minorOf(disputable, scale);
    final asked = minorOf(_amount.text, scale);
    setState(() => _touched = true);
    if (_details.text.trim().length < 5 || asked == null || (max != null && asked > max)) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final d = await ref.read(merchantRepoProvider).openDispute(
            p.id,
            reasonCode: _reason,
            reason: _details.text.trim(),
            amount: asked == max ? null : _amount.text.trim(),
          );
      if (!mounted) return;
      final router = GoRouter.of(context);
      Navigator.of(context).pop();
      router.go('/disputes/${d.id}');
    } catch (e) {
      if (mounted) {
        setState(() {
          _busy = false;
          _error = bizError(t, e);
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final p = widget.payment;
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final disputable = p.disputable ?? '0';
    final scale = disputable.contains('.') ? disputable.split('.')[1].length : 0;
    final max = minorOf(disputable, scale);
    final asked = minorOf(_amount.text, scale);
    final amountError = asked == null
        ? t('biz.open.amountBad', {'example': disputable})
        : (max != null && asked > max)
            ? t('biz.open.amountTooMuch', {'max': money(disputable, asset: p.asset)})
            : null;
    final detailsError = _details.text.trim().length < 5 ? t('biz.open.detailsShort') : null;

    return Padding(
      padding: EdgeInsets.fromLTRB(20, 0, 20, 20 + MediaQuery.viewInsetsOf(context).bottom),
      child: SingleChildScrollView(
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(t('biz.open.title'), style: Theme.of(context).textTheme.titleLarge?.copyWith(fontWeight: FontWeight.w800)),
          const SizedBox(height: 4),
          Text(t('biz.open.body', {'name': p.merchant.name}), style: TextStyle(fontSize: 13, color: muted)),
          const SizedBox(height: 12),
          GlassCard(
            child: Row(children: [
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(p.merchant.name, style: const TextStyle(fontWeight: FontWeight.w700)),
                  Text(fmtDate(context, p.paidAt, time: true), style: TextStyle(fontSize: 12, color: muted)),
                ]),
              ),
              Text(money(p.amount ?? '0', asset: p.asset), style: const TextStyle(fontWeight: FontWeight.w700)),
            ]),
          ),
          const SizedBox(height: 14),
          Text(t('biz.open.reasonLegend'), style: const TextStyle(fontWeight: FontWeight.w700)),
          const SizedBox(height: 8),
          for (final code in disputeReasons)
            ChoiceTile(
              key: Key('reason-$code'),
              selected: _reason == code,
              title: t('biz.reason.$code'),
              body: t('biz.reasonHint.$code'),
              onTap: () => setState(() => _reason = code),
            ),
          const SizedBox(height: 8),
          TextField(
            key: const Key('dispute-details'),
            controller: _details,
            maxLength: 1000,
            minLines: 3,
            maxLines: 6,
            onChanged: (_) => setState(() {}),
            decoration: InputDecoration(
              labelText: t('biz.open.details'),
              helperText: t('biz.open.detailsHint'),
              errorText: _touched ? detailsError : null,
            ),
          ),
          const SizedBox(height: 8),
          TextField(
            key: const Key('dispute-amount'),
            controller: _amount,
            keyboardType: const TextInputType.numberWithOptions(decimal: true),
            textDirection: TextDirection.ltr,
            onChanged: (_) => setState(() {}),
            decoration: InputDecoration(
              labelText: t('biz.open.amount', {'asset': p.asset}),
              helperText: t('biz.open.amountHint', {'max': money(disputable, asset: p.asset)}),
              errorText: _touched || _amount.text != disputable ? amountError : null,
            ),
          ),
          if (p.disputeWindowEndsAt != null) ...[
            const SizedBox(height: 6),
            Text(t('biz.open.windowEnds', {'date': fmtDate(context, p.disputeWindowEndsAt)}), style: TextStyle(fontSize: 12, color: muted)),
          ],
          if (_error != null) ...[const SizedBox(height: 10), ErrorBanner(_error!)],
          const SizedBox(height: 16),
          GradientButton(
            key: const Key('dispute-submit'),
            label: t('biz.open.submit'),
            icon: Icons.report_gmailerrorred_rounded,
            loading: _busy,
            onPressed: _busy ? null : _submit,
          ),
        ]),
      ),
    );
  }
}

/// One choice among several, as a whole tappable tile.
///
/// Not `RadioListTile`, for the reasons `create_card_screen.dart` gives: Flutter
/// moved radios under a `RadioGroup`, and the tile is the better touch target —
/// the whole row is the control. `Semantics(selected:)` keeps what the radio gave
/// a screen reader for free.
class ChoiceTile extends StatelessWidget {
  const ChoiceTile({super.key, required this.selected, required this.title, this.body, this.icon, this.trailing, required this.onTap});
  final bool selected;
  final String title;
  final String? body;
  final IconData? icon;
  final Widget? trailing;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Semantics(
        selected: selected,
        button: true,
        child: InkWell(
          borderRadius: BorderRadius.circular(12),
          onTap: onTap,
          child: Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(12),
              border: Border.all(width: selected ? 2 : 1, color: selected ? scheme.primary : Theme.of(context).dividerColor),
            ),
            child: Row(children: [
              Icon(icon ?? (selected ? Icons.radio_button_checked_rounded : Icons.radio_button_off_rounded),
                  size: 20, color: selected ? scheme.primary : muted),
              const SizedBox(width: 12),
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(title, style: const TextStyle(fontWeight: FontWeight.w600)),
                  if (body != null) Text(body!, style: TextStyle(fontSize: 12, color: muted)),
                ]),
              ),
              if (trailing != null) trailing!,
            ]),
          ),
        ),
      ),
    );
  }
}

/// A button sized to its label, for a row or a list tile.
///
/// The app theme gives outlined and filled buttons `Size.fromHeight(54)` — full
/// width, which is right for a screen's main action and wrong anywhere else: as a
/// `ListTile`'s trailing widget it asks for the whole row and the tile cannot lay
/// out at all (found on the emulator by `integration_test/merchant_test.dart`).
final ButtonStyle compactButton = OutlinedButton.styleFrom(
  minimumSize: const Size(64, 40),
  padding: const EdgeInsets.symmetric(horizontal: 14),
);

/// The confirming action in a dialog: a text button, in the danger colour for
/// something that cannot be undone — as the app's other confirmations are.
class DialogAction extends StatelessWidget {
  const DialogAction({super.key, required this.label, required this.onPressed, this.danger = false});
  final String label;
  final VoidCallback onPressed;
  final bool danger;

  @override
  Widget build(BuildContext context) => TextButton(
        onPressed: onPressed,
        style: danger ? TextButton.styleFrom(foregroundColor: Theme.of(context).colorScheme.error) : null,
        child: Text(label, style: const TextStyle(fontWeight: FontWeight.w700)),
      );
}
