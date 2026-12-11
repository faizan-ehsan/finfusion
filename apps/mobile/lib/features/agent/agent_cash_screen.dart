import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/api_client.dart';
import '../../core/growth_models.dart';
import '../../core/growth_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../core/payments_repo.dart' show newIdempotencyKey;
import '../../widgets/ui_kit.dart';
import '../grow/grow_widgets.dart';
import 'agent_widgets.dart';

/// Agent #4 and #5 — cash-in and cash-out at the counter (`CashOpForm`, M07 §3).
///
/// The customer's phone or @tag and the amount; the customer receives a
/// six-digit code and reads it out; the agent types it; the money moves. The
/// fee is shown before the code goes out, the code's countdown and tries left
/// while it waits, and a receipt at the end. Every rule — the limits, the
/// customer's verification, the fee — is the server's; this screen shows its
/// answers.
class AgentCashScreen extends ConsumerStatefulWidget {
  const AgentCashScreen({super.key, required this.kind});

  /// `cash_in` or `cash_out`.
  final String kind;

  @override
  ConsumerState<AgentCashScreen> createState() => _AgentCashScreenState();
}

class _AgentCashScreenState extends ConsumerState<AgentCashScreen> {
  final _customer = TextEditingController();
  final _amount = TextEditingController();
  final _code = TextEditingController();
  CustomerLookup? _label;
  CashOp? _op;
  String? _busy;
  String? _error;
  String? _startKey;
  String? _confirmKey;
  Timer? _tick;

  bool get _isIn => widget.kind == 'cash_in';

  @override
  void dispose() {
    _tick?.cancel();
    for (final c in [_customer, _amount, _code]) {
      c.dispose();
    }
    super.dispose();
  }

  void _watchClock() {
    _tick?.cancel();
    if (_op?.status != 'awaiting_otp') return;
    _tick = Timer.periodic(const Duration(seconds: 1), (_) {
      if (mounted) setState(() {});
    });
  }

  Future<void> _run(String what, Future<void> Function() fn) async {
    setState(() {
      _busy = what;
      _error = null;
    });
    try {
      await fn();
    } catch (e) {
      _error = apiErrorMessage(e);
      final op = _op;
      if (op != null) {
        try {
          _op = await ref.read(growthRepoProvider).cashOne(op.id);
        } catch (_) {/* keep what we have */}
      }
    }
    _watchClock();
    if (mounted) setState(() => _busy = null);
  }

  void _reset() {
    _tick?.cancel();
    setState(() {
      _op = null;
      _label = null;
      _error = null;
      _startKey = null;
      _confirmKey = null;
      _customer.clear();
      _amount.clear();
      _code.clear();
    });
    ref.invalidate(agentDashboardProvider);
  }

  /// The fee the server will charge (1.5%, at least Rs 15) — an estimate; the server's figure is the one that counts.
  String _fee(String amount) {
    final paisa = ((double.tryParse(amount) ?? 0) * 100).round();
    final fee = (paisa * 150 / 10000).round();
    return ((fee < 1500 ? 1500 : fee) / 100).toStringAsFixed(2);
  }

  int _secondsLeft(CashOp op) {
    final at = op.codeExpiresAt == null ? null : DateTime.tryParse(op.codeExpiresAt!);
    if (at == null) return 0;
    final s = at.difference(DateTime.now()).inSeconds;
    return s < 0 ? 0 : s;
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final repo = ref.read(growthRepoProvider);
    return AgentPage(
      title: t(_isIn ? 'g.cash.titleIn' : 'g.cash.titleOut'),
      builder: (context, agent) {
        final op = _op;
        if (op != null && op.status == 'posted') {
          return [
            GlassCard(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Row(children: [
                  Icon(Icons.check_circle_rounded, color: Colors.green.shade600, size: 36),
                  const SizedBox(width: 10),
                  Expanded(child: Text(t(_isIn ? 'g.cash.doneIn' : 'g.cash.doneOut'), style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w800))),
                ]),
                const SizedBox(height: 8),
                Text(t(_isIn ? 'g.cash.doneInBody' : 'g.cash.doneOutBody', {'amount': op.amount})),
                const SizedBox(height: 12),
                LineItem(title: t('g.cash.customer'), trailing: Text(op.customerLabel ?? '')),
                LineItem(title: t('g.cash.amount'), trailing: Text(pkr(op.amount))),
                if (!_isIn) LineItem(title: t('g.cash.fee'), trailing: Text(pkr(op.fee))),
                LineItem(title: t('g.cash.yourCommission'), trailing: Text(pkr(op.commission))),
                LineItem(title: t('g.cash.reference'), subtitle: op.id),
              ]),
            ),
            const SizedBox(height: 12),
            GradientButton(key: const Key('cash-another'), label: t('g.cash.another'), onPressed: _reset),
          ];
        }
        if (op != null && op.status != 'awaiting_otp') {
          return [
            GlassCard(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Icon(Icons.cancel_rounded, color: Theme.of(context).colorScheme.error, size: 36),
                const SizedBox(height: 8),
                Text(t('g.cash.ended.${op.status}'), style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w800)),
                if (op.failureMessage != null) Text(op.failureMessage!),
              ]),
            ),
            const SizedBox(height: 12),
            GradientButton(label: t('g.cash.startAgain'), onPressed: _reset),
          ];
        }
        if (op != null) {
          final left = _secondsLeft(op);
          return [
            SectionLabel(t('g.cash.enterCode')),
            Text(t('g.cash.enterCodeHint', {'name': op.customerLabel ?? ''})),
            if (op.codeSent == false) ...[
              const SizedBox(height: 8),
              Text(t('g.cash.notSent'), style: const TextStyle(fontWeight: FontWeight.w700)),
              Text(t('g.cash.notSentBody')),
            ],
            const SizedBox(height: 10),
            LineItem(title: t('g.cash.amount'), trailing: Text(pkr(op.amount))),
            if (!_isIn) LineItem(title: t('g.cash.fee'), trailing: Text(pkr(op.fee))),
            if (!_isIn) LineItem(title: t('g.cash.total'), trailing: Text(pkr(op.total), style: const TextStyle(fontWeight: FontWeight.w800))),
            GlassField(
              key: const Key('cash-code'),
              controller: _code,
              label: t('g.cash.code'),
              keyboardType: TextInputType.number,
              ltr: true,
              icon: Icons.key_rounded,
              onChanged: (_) => setState(() {}),
            ),
            const SizedBox(height: 4),
            Text(t('g.cash.codeHint', {'seconds': left, 'tries': op.attemptsLeft ?? 0}), style: const TextStyle(fontSize: 12)),
            const SizedBox(height: 12),
            GradientButton(
              key: const Key('cash-confirm'),
              label: t(_isIn ? 'g.cash.confirmIn' : 'g.cash.confirmOut'),
              loading: _busy == 'confirm',
              onPressed: _code.text.trim().length == 6 && left > 0
                  ? () => _run('confirm', () async {
                        _confirmKey ??= newIdempotencyKey('confirm');
                        _op = await repo.confirm(op.id, _code.text.trim(), idempotencyKey: _confirmKey!);
                        _confirmKey = null;
                        ref.invalidate(agentDashboardProvider);
                      })
                  : null,
            ),
            const SizedBox(height: 8),
            Row(children: [
              Expanded(
                child: OutlinedButton.icon(
                  onPressed: _busy != null ? null : () => _run('resend', () async => _op = await repo.resend(op.id)),
                  icon: const Icon(Icons.refresh_rounded),
                  label: Text(t('g.cash.resend')),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: TextButton(
                  onPressed: _busy != null ? null : () => _run('cancel', () async => _op = await repo.cancel(op.id)),
                  child: Text(t('g.cash.cancel')),
                ),
              ),
            ]),
            if (_error != null) FormMessage(text: _error!, ok: false),
          ];
        }
        final amountOk = isAmount(_amount.text);
        return [
          Text(t(_isIn ? 'g.cash.introIn' : 'g.cash.introOut')),
          const SizedBox(height: 12),
          GlassField(
            key: const Key('cash-customer'),
            controller: _customer,
            label: t('g.cash.customer'),
            ltr: true,
            icon: Icons.person_search_outlined,
            onChanged: (_) => setState(() => _label = null),
          ),
          const SizedBox(height: 4),
          Text(t('g.cash.customerHint'), style: const TextStyle(fontSize: 12)),
          Align(
            alignment: AlignmentDirectional.centerEnd,
            child: TextButton.icon(
              onPressed: _customer.text.trim().length < 2 || _busy != null
                  ? null
                  : () => _run('lookup', () async => _label = await repo.lookup(_customer.text.trim())),
              icon: const Icon(Icons.search_rounded),
              label: Text(t('g.cash.find')),
            ),
          ),
          if (_label != null)
            LineItem(
              icon: _label!.eligible ? Icons.verified_user_outlined : Icons.warning_amber_rounded,
              title: _label!.customerLabel,
              subtitle: _label!.eligible ? t('g.cash.canServe') : t('g.cash.reason.${_label!.reason ?? 'customer_kyc_required'}'),
            ),
          GlassField(
            key: const Key('cash-amount'),
            controller: _amount,
            label: t('g.cash.amount'),
            keyboardType: const TextInputType.numberWithOptions(decimal: true),
            ltr: true,
            onChanged: (_) => setState(() {}),
          ),
          const SizedBox(height: 4),
          Text(t('g.cash.amountHint'), style: const TextStyle(fontSize: 12)),
          if (!_isIn && amountOk) Text(t('g.cash.feeNote', {'fee': _fee(_amount.text)}), style: const TextStyle(fontSize: 12)),
          const SizedBox(height: 12),
          GradientButton(
            key: const Key('cash-send-code'),
            label: t('g.cash.sendCode'),
            loading: _busy == 'start',
            onPressed: amountOk && _customer.text.trim().length >= 2 && agent.status == 'approved'
                ? () => _run('start', () async {
                      _startKey ??= newIdempotencyKey(widget.kind);
                      _op = await repo.startCash(_isIn ? 'cashin' : 'cashout',
                          customer: _customer.text.trim(), amount: _amount.text.trim(), idempotencyKey: _startKey!);
                      _startKey = null;
                    })
                : null,
          ),
          if (_error != null) FormMessage(text: _error!, ok: false),
        ];
      },
    );
  }
}
