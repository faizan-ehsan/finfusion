import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/m04_repo.dart';
import '../../core/payments_models.dart';
import '../../core/payments_repo.dart' show newIdempotencyKey;
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';
import 'bills_screen.dart' show categoryIcon, categoryLabel;

/// `/bills/pay` — reference → details → pay → receipt (mobile screen 30).
///
/// ## One screen, four states, no navigation
///
/// The four steps are one route because they are one decision. Pushing a route
/// per step means the back button unwinds a payment halfway through, and it
/// means the receipt is a screen you can navigate *back into* after the money
/// has moved — which is how a receipt starts looking like a live bill.
///
/// ## The idempotency key is minted once per attempt
///
/// `_idemKey` is set when the user reaches the confirm state and cleared only
/// when they start a *different* payment. A retry after a timeout reuses it, so
/// the server replays the first payment instead of making a second one. Minting
/// inside `onPressed` would give every tap a fresh key, which is the classic way
/// a double-tap becomes a double payment.
class BillPayScreen extends ConsumerStatefulWidget {
  const BillPayScreen({super.key, this.billerId, this.reference});

  /// Pre-selected from the directory or a saved row.
  final String? billerId;
  final String? reference;

  @override
  ConsumerState<BillPayScreen> createState() => _BillPayScreenState();
}

enum _Step { reference, details, receipt }

class _BillPayScreenState extends ConsumerState<BillPayScreen> {
  final _reference = TextEditingController();
  final _nickname = TextEditingController();

  String? _billerId;
  Bill? _bill;
  _Step _step = _Step.reference;
  bool _busy = false;
  String? _error;
  String? _idemKey;
  bool _save = false;
  bool _savedOk = false;

  @override
  void initState() {
    super.initState();
    _billerId = widget.billerId;
    if (widget.reference != null) _reference.text = widget.reference!;
  }

  @override
  void dispose() {
    _reference.dispose();
    _nickname.dispose();
    super.dispose();
  }

  Biller? _biller(List<Biller> all) {
    for (final b in all) {
      if (b.id == _billerId) return b;
    }
    return null;
  }

  Future<void> _fetch(Translator t, Biller biller) async {
    final reference = _reference.text.trim();
    if (reference.isEmpty) {
      setState(() => _error = t('error.referenceRequired'));
      return;
    }
    // Checked here as well as on the server, because the server's 400 costs a
    // round trip and says less. The server remains the authority — this is a
    // courtesy, not a validation layer.
    if (reference.length != biller.referenceLength) {
      setState(() => _error = t('bill.referenceTooShort', {
            'actual': reference.length,
            'expected': biller.referenceLength,
          }));
      return;
    }

    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final bill = await ref
          .read(m04RepoProvider)
          .fetchBill(billerId: biller.id, reference: reference);
      if (!mounted) return;
      setState(() {
        _bill = bill;
        _step = _Step.details;
        // A new bill is a new attempt, so it gets a new key.
        _idemKey = newIdempotencyKey('bill');
        _busy = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = apiErrorMessage(e);
        _busy = false;
      });
    }
  }

  Future<void> _pay(Translator t) async {
    final bill = _bill;
    final key = _idemKey;
    if (bill == null || key == null) return;

    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final paid = await ref.read(m04RepoProvider).payBill(bill.id, idempotencyKey: key);
      if (!mounted) return;

      if (_save) await _saveReference(bill);
      ref
        ..invalidate(billHistoryProvider)
        ..invalidate(savedBillersProvider);

      setState(() {
        _bill = paid;
        _step = _Step.receipt;
        _busy = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = apiErrorMessage(e);
        _busy = false;
      });
    }
  }

  /// Saving the reference must not be able to fail the payment.
  ///
  /// The money has already moved by the time this runs. Letting a failed
  /// convenience write throw into the payment's catch block would show "that did
  /// not work" over a bill that was, in fact, paid — the worst error message a
  /// payments app can produce.
  Future<void> _saveReference(Bill bill) async {
    try {
      await ref.read(m04RepoProvider).saveBiller(
            billerId: bill.billerId,
            reference: bill.reference,
            nickname: _nickname.text.trim().isEmpty ? null : _nickname.text.trim(),
          );
      if (mounted) setState(() => _savedOk = true);
    } catch (_) {
      // Swallowed on purpose. The reference can be saved again next time.
    }
  }

  void _reset() {
    setState(() {
      _bill = null;
      _step = _Step.reference;
      _reference.clear();
      _nickname.clear();
      _idemKey = null;
      _save = false;
      _savedOk = false;
      _error = null;
    });
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final billers = ref.watch(billersProvider);

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(
          onPressed: () => _step == _Step.details ? _reset() : context.go('/bills'),
        ),
        title: Text(t('bill.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.7,
        child: SafeArea(
          child: billers.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(
              child: Padding(padding: const EdgeInsets.all(24), child: ErrorBanner(apiErrorMessage(e))),
            ),
            data: (all) {
              final biller = _biller(all);
              return ListView(
                padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
                children: [
                  FadeInColumn(children: [
                    _Stepper(step: _step, t: t),
                    const SizedBox(height: 20),
                    if (_error != null) ...[
                      ErrorBanner(_error!),
                      const SizedBox(height: 14),
                    ],
                    if (_step == _Step.reference) ..._referenceStep(t, all, biller),
                    if (_step == _Step.details) ..._detailsStep(t),
                    if (_step == _Step.receipt) ..._receiptStep(t),
                  ]),
                ],
              );
            },
          ),
        ),
      ),
    );
  }

  // --- Step 1: pick a biller, type a reference -------------------------------

  List<Widget> _referenceStep(Translator t, List<Biller> all, Biller? biller) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return [
      GlassCard(
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          DropdownButtonFormField<String>(
            initialValue: _billerId,
            isExpanded: true,
            decoration: InputDecoration(
              labelText: t('bills.allBillers'),
              border: const OutlineInputBorder(),
            ),
            items: [
              for (final b in all)
                DropdownMenuItem(
                  value: b.id,
                  child: Row(children: [
                    Icon(categoryIcon(b.category), size: 18),
                    const SizedBox(width: 10),
                    Expanded(child: Text(b.name, overflow: TextOverflow.ellipsis)),
                  ]),
                ),
            ],
            onChanged: (v) => setState(() {
              _billerId = v;
              _error = null;
            }),
          ),
          const SizedBox(height: 16),
          GlassField(
            controller: _reference,
            label: t('bill.referenceLabel'),
            icon: Icons.tag_rounded,
            keyboardType: TextInputType.number,
            // A consumer number is an identifier. Left to the paragraph
            // direction it mirrors in Urdu and the user reads back digits in the
            // wrong order — on the field that decides whose bill gets paid.
            ltr: true,
            onChanged: (_) => setState(() => _error = null),
          ),
          if (biller != null) ...[
            const SizedBox(height: 8),
            Text(
              t('bill.referenceHelp', {
                'hint': biller.referenceHint,
                'length': biller.referenceLength,
              }),
              style: TextStyle(fontSize: 12, color: muted),
            ),
            if (biller.chargesSurcharge) ...[
              const SizedBox(height: 6),
              Row(children: [
                Icon(Icons.info_outline_rounded, size: 14, color: muted),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(t('bills.surcharge'), style: TextStyle(fontSize: 12, color: muted)),
                ),
              ]),
            ],
          ],
        ]),
      ),
      const SizedBox(height: 18),
      GradientButton(
        label: biller == null ? t('bill.chooseBiller') : t('bill.fetch'),
        icon: Icons.search_rounded,
        loading: _busy,
        onPressed: biller == null || _busy ? null : () => _fetch(t, biller),
      ),
    ];
  }

  // --- Step 2: the bill, then pay -------------------------------------------

  List<Widget> _detailsStep(Translator t) {
    final bill = _bill!;
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final blocked = bill.alreadyPaid || bill.status == 'paid';

    return [
      GlassCard(
        child: Column(children: [
          Icon(categoryIcon(bill.category), size: 28, color: Theme.of(context).colorScheme.primary),
          const SizedBox(height: 8),
          Text(bill.billerName,
              style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w800)),
          Text(categoryLabel(t, bill.category), style: TextStyle(fontSize: 12, color: muted)),
          const SizedBox(height: 16),
          _Row(label: t('bill.customer'), value: bill.customerName),
          _Row(label: t('bill.period'), value: bill.period),
          _Row(
            label: t('bill.dueDate'),
            value: shortDate(bill.dueDate),
            tone: bill.overdue ? Theme.of(context).colorScheme.error : null,
          ),
          const Divider(height: 24),
          _Row(label: t('bill.amount'), value: money(bill.amount, asset: bill.asset)),
          // Shown only when non-zero: a "Late surcharge 0.00" line on a bill paid
          // on time is noise that trains people to skip the fee rows.
          if (bill.surcharge != '0.00' && bill.surcharge != '0')
            _Row(
              label: t('bill.lateFee'),
              value: money(bill.surcharge, asset: bill.asset),
              tone: Theme.of(context).colorScheme.error,
            ),
          _Row(label: t('bill.fee'), value: money(bill.fee, asset: bill.asset)),
          const Divider(height: 24),
          _Row(
            label: t('bill.total'),
            value: money(bill.total, asset: bill.asset),
            bold: true,
          ),
        ]),
      ),
      const SizedBox(height: 14),

      if (bill.overdue && !blocked)
        _Notice(
          icon: Icons.schedule_rounded,
          tone: Theme.of(context).colorScheme.error,
          title: t('bill.overdue'),
          body: t('bill.overdueBody', {'amount': money(bill.surcharge, asset: bill.asset)}),
        ),

      // `alreadyPaid` is the one state auto-pay must never act on and the one
      // this screen must never let a person pay into. It is a fact from the
      // biller, not an error, so it reads as information with the pay button
      // simply gone.
      if (blocked)
        _Notice(
          icon: Icons.check_circle_outline_rounded,
          tone: Colors.green.shade600,
          title: t('bill.alreadyPaid'),
          body: t('bill.alreadyPaidBody', {'biller': bill.billerName}),
        ),

      if (!blocked) ...[
        const SizedBox(height: 6),
        CheckboxListTile(
          value: _save,
          onChanged: (v) => setState(() => _save = v ?? false),
          controlAffinity: ListTileControlAffinity.leading,
          contentPadding: EdgeInsets.zero,
          title: Text(t('bill.saveReference'), style: const TextStyle(fontSize: 14)),
        ),
        if (_save)
          Padding(
            padding: const EdgeInsets.only(bottom: 12),
            child: GlassField(
              controller: _nickname,
              label: t('bill.saveReferenceHint'),
              icon: Icons.bookmark_outline_rounded,
            ),
          ),
        const SizedBox(height: 8),
        GradientButton(
          label: _busy
              ? t('bill.paying')
              : t('bill.pay', {'total': money(bill.total, asset: bill.asset)}),
          icon: Icons.lock_rounded,
          loading: _busy,
          onPressed: _busy ? null : () => _pay(t),
        ),
      ] else ...[
        const SizedBox(height: 8),
        OutlinedButton(onPressed: _reset, child: Text(t('bill.payAnother'))),
      ],
    ];
  }

  // --- Step 3: receipt -------------------------------------------------------

  List<Widget> _receiptStep(Translator t) {
    final bill = _bill!;
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);

    return [
      GlassCard(
        child: Column(children: [
          Icon(Icons.check_circle_rounded, size: 44, color: Colors.green.shade600),
          const SizedBox(height: 10),
          Text(t('bill.paid'), style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w800)),
          const SizedBox(height: 4),
          Text(
            t('bill.paidBody', {
              'biller': bill.billerName,
              'amount': money(bill.total, asset: bill.asset),
            }),
            textAlign: TextAlign.center,
            style: TextStyle(fontSize: 13, color: muted),
          ),
          // The server tells us when a request replayed an earlier payment
          // rather than moving money. Saying so is the difference between a user
          // who trusts the retry and a user who checks their balance.
          if (bill.replayed) ...[
            const SizedBox(height: 10),
            Text(t('bill.replayed'),
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 12, color: muted, fontStyle: FontStyle.italic)),
          ],
          const SizedBox(height: 18),
          _Row(label: t('bill.period'), value: bill.period),
          _Row(label: t('bill.total'), value: money(bill.total, asset: bill.asset), bold: true),
          if (bill.paidAt != null) _Row(label: t('bill.stepPay'), value: shortDate(bill.paidAt!)),
          _CopyRow(label: t('bill.referenceLabel'), value: bill.reference),
          if (_savedOk) ...[
            const SizedBox(height: 10),
            Row(mainAxisAlignment: MainAxisAlignment.center, children: [
              Icon(Icons.bookmark_added_rounded, size: 15, color: Colors.green.shade600),
              const SizedBox(width: 6),
              Text(t('bill.saved'),
                  style: TextStyle(fontSize: 12, color: Colors.green.shade600)),
            ]),
          ],
        ]),
      ),
      const SizedBox(height: 18),
      GradientButton(
        label: t('bill.payAnother'),
        icon: Icons.add_rounded,
        onPressed: _reset,
      ),
      const SizedBox(height: 10),
      TextButton(onPressed: () => context.go('/bills'), child: Text(t('action.done'))),
    ];
  }
}

// --- Pieces -------------------------------------------------------------------

class _Stepper extends StatelessWidget {
  const _Stepper({required this.step, required this.t});
  final _Step step;
  final Translator t;

  @override
  Widget build(BuildContext context) {
    final primary = Theme.of(context).colorScheme.primary;
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.5);
    final labels = [t('bill.stepReference'), t('bill.stepDetails'), t('bill.stepReceipt')];
    final index = switch (step) {
      _Step.reference => 0,
      _Step.details => 1,
      _Step.receipt => 2,
    };

    return Row(
      children: [
        for (var i = 0; i < labels.length; i++) ...[
          Expanded(
            child: Column(children: [
              Container(
                height: 3,
                decoration: BoxDecoration(
                  color: i <= index ? primary : primary.withValues(alpha: 0.15),
                  borderRadius: BorderRadius.circular(2),
                ),
              ),
              const SizedBox(height: 6),
              Text(
                labels[i],
                style: TextStyle(
                  fontSize: 10,
                  fontWeight: i == index ? FontWeight.w800 : FontWeight.w500,
                  color: i <= index ? null : muted,
                ),
              ),
            ]),
          ),
          if (i != labels.length - 1) const SizedBox(width: 6),
        ],
      ],
    );
  }
}

class _Row extends StatelessWidget {
  const _Row({required this.label, required this.value, this.bold = false, this.tone});
  final String label;
  final String value;
  final bool bold;
  final Color? tone;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 5),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Expanded(
            child: Text(label,
                style: TextStyle(fontSize: 13, color: bold ? null : muted)),
          ),
          const SizedBox(width: 12),
          // The value is an amount or an identifier in most rows, so it is an
          // LTR island: in Urdu the bidi algorithm otherwise reorders a figure
          // like "1,240.00 PKR" into "PKR 1,240.00" with the digits regrouped.
          Directionality(
            textDirection: TextDirection.ltr,
            child: Text(
              value,
              textAlign: TextAlign.end,
              style: TextStyle(
                fontSize: bold ? 16 : 13,
                fontWeight: bold ? FontWeight.w800 : FontWeight.w600,
                color: tone,
                fontFeatures: const [FontFeature.tabularFigures()],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _CopyRow extends StatelessWidget {
  const _CopyRow({required this.label, required this.value});
  final String label;
  final String value;

  @override
  Widget build(BuildContext context) => InkWell(
        onTap: () {
          Clipboard.setData(ClipboardData(text: value));
          ScaffoldMessenger.of(context)
              .showSnackBar(SnackBar(content: Text(value), duration: const Duration(seconds: 1)));
        },
        child: Row(children: [
          Expanded(child: _Row(label: label, value: value)),
          const Icon(Icons.copy_rounded, size: 14),
        ]),
      );
}

class _Notice extends StatelessWidget {
  const _Notice({required this.icon, required this.tone, required this.title, required this.body});
  final IconData icon;
  final Color tone;
  final String title;
  final String body;

  @override
  Widget build(BuildContext context) => Container(
        margin: const EdgeInsets.only(bottom: 14),
        padding: const EdgeInsets.all(14),
        decoration: BoxDecoration(
          color: tone.withValues(alpha: 0.10),
          borderRadius: BorderRadius.circular(14),
          border: Border.all(color: tone.withValues(alpha: 0.3)),
        ),
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Icon(icon, size: 18, color: tone),
          const SizedBox(width: 10),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(title, style: TextStyle(fontWeight: FontWeight.w700, color: tone)),
              const SizedBox(height: 2),
              Text(body, style: const TextStyle(fontSize: 12)),
            ]),
          ),
        ]),
      );
}
