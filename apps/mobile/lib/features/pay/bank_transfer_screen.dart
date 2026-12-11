import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/money_repo.dart';
import '../../core/payments_repo.dart';
import '../../widgets/common.dart';
import '../../widgets/step_up_sheet.dart';
import '../../widgets/ui_kit.dart';
import 'pay_widgets.dart';

/// `/pay/bank` — send to an IBAN (mobile screen 25).
///
/// ## Why this is not the same screen as Send
///
/// Sending to a `@tag` is reversible in practice: the other person is on the
/// platform and can send it back. A bank transfer leaves, and once the rail has
/// it, nobody here can pull it back. So this screen does three things Send does
/// not:
///
///  * **Title fetch.** The bank tells us whose account that IBAN is before the
///    money moves, and the user has to look at the name and agree to it. A
///    mistyped digit becomes a stranger's name on screen instead of a stranger's
///    balance an hour later.
///  * **Rail choice with the trade-off visible.** Instant costs more and caps
///    lower; standard is cheaper and slower. Both facts are on the option, not
///    in a help article.
///  * **A confirm step that repeats the name.** The last thing seen before the
///    button is the beneficiary, not the amount.
class BankTransferScreen extends ConsumerStatefulWidget {
  const BankTransferScreen({super.key});

  @override
  ConsumerState<BankTransferScreen> createState() => _BankTransferScreenState();
}

enum _Step { where, amount, confirm }

class _BankTransferScreenState extends ConsumerState<BankTransferScreen> {
  final _iban = TextEditingController();
  final _amount = TextEditingController();
  final _note = TextEditingController();

  _Step _step = _Step.where;
  Timer? _debounce;
  bool _fetching = false;
  TitleFetch? _title;
  String? _titleError;

  BankQuote? _quote;
  RailOption? _rail;
  bool _quoting = false;

  bool _sending = false;
  String? _error;
  bool _stepUpNeeded = false;

  @override
  void dispose() {
    _debounce?.cancel();
    _iban.dispose();
    _amount.dispose();
    _note.dispose();
    super.dispose();
  }

  /// Look the IBAN up as it is typed, but only once it could plausibly be one.
  ///
  /// Firing on every keystroke would send fifteen lookups for one IBAN and show
  /// fifteen "not found" errors on the way to a valid one.
  void _onIbanChanged(String v) {
    _debounce?.cancel();
    final clean = v.replaceAll(' ', '');
    setState(() {
      _title = null;
      _titleError = null;
    });
    if (clean.length < 15) return;
    _debounce = Timer(const Duration(milliseconds: 500), () => _fetchTitle(clean));
  }

  Future<void> _fetchTitle(String iban) async {
    setState(() {
      _fetching = true;
      _titleError = null;
    });
    try {
      final t = await ref.read(paymentsRepoProvider).titleFetch(iban);
      if (mounted) setState(() => _title = t);
    } catch (e) {
      if (mounted) setState(() => _titleError = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _fetching = false);
    }
  }

  Future<void> _quoteRails() async {
    final amt = _amount.text.trim();
    if (amt.isEmpty) return;
    setState(() {
      _quoting = true;
      _error = null;
    });
    try {
      final q = await ref.read(paymentsRepoProvider).bankQuote('USD', amt);
      if (!mounted) return;
      setState(() {
        _quote = q;
        // Preselect the cheapest rail that can actually carry this amount.
        // Preselecting one that cannot is how you get a form that fails on
        // submit for a reason chosen before the user typed anything.
        final usable = q.rails.where((r) => r.fits(amt)).toList();
        _rail = usable.isEmpty ? null : usable.first;
      });
    } catch (e) {
      if (mounted) setState(() => _error = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _quoting = false);
    }
  }

  Future<void> _send() async {
    setState(() {
      _sending = true;
      _error = null;
      _stepUpNeeded = false;
    });
    try {
      final t = await ref.read(paymentsRepoProvider).sendBank(
            iban: _iban.text.replaceAll(' ', ''),
            asset: 'USD',
            amount: _amount.text.trim(),
            rail: _rail!.rail,
            note: _note.text.trim(),
            // The name the user actually agreed to. The server checks it still
            // matches, so a title that changed between look and tap stops the
            // transfer instead of quietly sending to whoever it is now.
            confirmedTitle: _title?.title,
            idempotencyKey: newIdempotencyKey('bank'),
          );
      if (!mounted) return;
      ref.invalidate(walletsProvider);
      ref.invalidate(transfersProvider);
      ref.invalidate(activityProvider);
      context.go('/pay/transfers/${t.id}');
    } catch (e) {
      final code = e is DioException && e.response?.data is Map
          ? (e.response!.data['error']?['code'] as String?)
          : null;
      if (mounted) {
        setState(() {
          if (code == 'step_up_required') {
            _stepUpNeeded = true;
          } else {
            _error = apiErrorMessage(e);
          }
        });
      }
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    return Scaffold(
      appBar: AppBar(
        leading: BackButton(
          onPressed: () {
            // Back walks the steps, not the router — otherwise a user correcting
            // an amount is thrown out of the flow and has to retype the IBAN.
            if (_step == _Step.where) {
              context.go('/pay');
            } else {
              setState(() => _step = _Step.values[_step.index - 1]);
            }
          },
        ),
        title: Text(t('mp.bt.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.7,
        child: SafeArea(
          child: Column(children: [
            _StepBar(index: _step.index, of: _Step.values.length),
            Expanded(
              child: switch (_step) {
                _Step.where => _where(),
                _Step.amount => _amountStep(),
                _Step.confirm => _confirm(),
              },
            ),
          ]),
        ),
      ),
    );
  }

  // --- Step 1: whose account -------------------------------------------------

  Widget _where() {
    final t = ref.read(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return ListView(
      padding: const EdgeInsets.fromLTRB(20, 16, 20, 32),
      children: [
        TextField(
          controller: _iban,
          onChanged: _onIbanChanged,
          textCapitalization: TextCapitalization.characters,
          // An IBAN is never right-to-left even in an RTL layout: it is a
          // machine identifier, and mirroring it makes the country prefix land
          // at the wrong end.
          textDirection: TextDirection.ltr,
          inputFormatters: [
            FilteringTextInputFormatter.allow(RegExp('[a-zA-Z0-9 ]')),
            LengthLimitingTextInputFormatter(42),
          ],
          decoration: InputDecoration(
            labelText: t('mp.bt.iban'),
            hintText: 'PK36SCBL0000001123456702',
            prefixIcon: const Icon(Icons.account_balance_rounded),
            suffixIcon: _fetching
                ? const Padding(
                    padding: EdgeInsets.all(14),
                    child: SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)),
                  )
                : null,
          ),
        ),
        const SizedBox(height: 8),
        Text(t('mp.bt.check'),
            style: TextStyle(fontSize: 12, color: muted)),
        const SizedBox(height: 16),

        if (_titleError != null) ErrorBanner(_titleError!),

        if (_title != null)
          GlassCard(
            child: Column(children: [
              Text(t('mp.bt.belongs'),
                  style: TextStyle(fontSize: 10, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted)),
              const SizedBox(height: 10),
              Avatar(_title!.title, radius: 26),
              const SizedBox(height: 10),
              Text(_title!.title,
                  textAlign: TextAlign.center,
                  style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w700)),
              // `bankName`, not `bank` — the field the web client guessed at and
              // rendered blank for every transfer. Empty rather than null when
              // the rail does not name the bank, so the check is on content.
              if (_title!.bankName.isNotEmpty) ...[
                const SizedBox(height: 2),
                Text(_title!.bankName, style: TextStyle(fontSize: 12, color: muted)),
              ],
              const SizedBox(height: 4),
              Directionality(
                textDirection: TextDirection.ltr,
                child: Text(_title!.formatted, style: TextStyle(fontSize: 12, color: muted)),
              ),
              const SizedBox(height: 16),
              GradientButton(
                label: t('mp.bt.yes'),
                icon: Icons.arrow_forward_rounded,
                onPressed: () {
                  setState(() => _step = _Step.amount);
                  _quoteRails();
                },
              ),
              const SizedBox(height: 4),
              Text(t('mp.bt.fix'),
                  textAlign: TextAlign.center, style: TextStyle(fontSize: 11, color: muted)),
            ]),
          ),
      ],
    );
  }

  // --- Step 2: how much, and by which rail -----------------------------------

  Widget _amountStep() {
    final t = ref.read(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final amt = _amount.text.trim();

    return ListView(
      padding: const EdgeInsets.fromLTRB(20, 16, 20, 32),
      children: [
        Text(t('mp.bt.to', {'name': _title?.title ?? t('mp.bt.thisAccount')}),
            textAlign: TextAlign.center, style: TextStyle(fontSize: 13, color: muted)),
        const SizedBox(height: 16),
        // Currency as a sibling, not `suffixText` — a centred field with no
        // border lays the suffix out at the far edge, where it was off screen.
        // A bare "0.00" on the one screen that sends money irrecoverably out of
        // the platform is not a label anyone should have to infer.
        Row(
          mainAxisAlignment: MainAxisAlignment.center,
          crossAxisAlignment: CrossAxisAlignment.baseline,
          textBaseline: TextBaseline.alphabetic,
          children: [
            Flexible(
              child: IntrinsicWidth(
                child: TextField(
                  controller: _amount,
                  autofocus: true,
                  textAlign: TextAlign.center,
                  keyboardType: const TextInputType.numberWithOptions(decimal: true),
                  inputFormatters: [FilteringTextInputFormatter.allow(RegExp(r'[0-9.]'))],
                  style: const TextStyle(fontSize: 38, fontWeight: FontWeight.w800),
                  decoration: const InputDecoration(
                    hintText: '0.00',
                    border: InputBorder.none,
                    isDense: true,
                    // See the note on the same field in create_schedule_screen:
                    // the themed fill shrink-wraps to the hint and reads as a
                    // small pill rather than a headline amount.
                    filled: false,
                    contentPadding: EdgeInsets.symmetric(vertical: 8),
                  ),
                  onChanged: (_) {
                    setState(() {});
                    _debounce?.cancel();
                    _debounce = Timer(const Duration(milliseconds: 450), _quoteRails);
                  },
                ),
              ),
            ),
            const SizedBox(width: 6),
            Text('USD', style: TextStyle(fontSize: 16, fontWeight: FontWeight.w700, color: muted)),
          ],
        ),
        const SizedBox(height: 20),

        if (_quoting) const Center(child: CircularProgressIndicator()),

        if (_quote != null && !_quoting) ...[
          Text(t('mp.bt.how'),
              style: TextStyle(fontSize: 10, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted)),
          const SizedBox(height: 8),
          for (final r in _quote!.rails)
            _RailTile(
              rail: r,
              asset: 'USD',
              selected: _rail?.rail == r.rail,
              // A rail that cannot carry this amount is shown and disabled, not
              // hidden: "instant tops out at 25,000" is information, and a rail
              // that silently vanishes looks like a bug.
              enabled: r.fits(amt),
              onTap: () => setState(() => _rail = r),
            ),
          const SizedBox(height: 16),
        ],

        TextField(
          controller: _note,
          maxLength: 140,
          decoration: InputDecoration(
            labelText: t('mp.bt.ref'),
            hintText: t('mp.bt.refHint'),
            prefixIcon: const Icon(Icons.notes_rounded),
          ),
        ),

        if (_error != null) ErrorBanner(_error!),
        const SizedBox(height: 8),
        GradientButton(
          label: t('mp.bt.review'),
          icon: Icons.arrow_forward_rounded,
          onPressed: (amt.isEmpty || _rail == null) ? null : () => setState(() => _step = _Step.confirm),
        ),
      ],
    );
  }

  // --- Step 3: look at it once more ------------------------------------------

  Widget _confirm() {
    final t = ref.read(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final rail = _rail!;
    final amt = _amount.text.trim();

    return ListView(
      padding: const EdgeInsets.fromLTRB(20, 16, 20, 32),
      children: [
        FadeInColumn(children: [
          GlassCard(
            child: Column(children: [
              Avatar(_title?.title, radius: 28),
              const SizedBox(height: 10),
              Text(_title?.title ?? t('mp.bt.beneficiary'),
                  style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
              if (_title?.bankName.isNotEmpty ?? false)
                Text(_title!.bankName, style: TextStyle(fontSize: 12, color: muted)),
              const SizedBox(height: 14),
              Money(amt, 'USD', size: 30),
              const SizedBox(height: 14),
              const Divider(),
              _Line(t('mp.bt.fee'), '${rail.fee} USD', muted),
              _Line(t('mp.bt.receive'), '$amt USD', muted),
              // `total` is quoted by the server, not computed here. Adding fee
              // to amount in Dart would be a float doing money's job, which
              // ADR-006 forbids for exactly the reason you would expect.
              _Line(t('mp.bt.total'), '${rail.total} USD', muted, bold: true),
              _Line(t('mp.bt.arrives'), etaLabel(t, rail.etaSeconds), muted),
              if (_note.text.trim().isNotEmpty) _Line(t('mp.bt.reference'), _note.text.trim(), muted),
            ]),
          ),
          const SizedBox(height: 12),
          Text(
            t('mp.bt.warn'),
            textAlign: TextAlign.center,
            style: TextStyle(fontSize: 12, color: muted),
          ),
          const SizedBox(height: 16),

          if (_error != null) ErrorBanner(_error!),
          if (_stepUpNeeded) ...[
            GlassCard(
              padding: const EdgeInsets.all(16),
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(t('mp.bt.confirm'), style: const TextStyle(fontWeight: FontWeight.w700)),
                const SizedBox(height: 4),
                Text(t('mp.bt.always'),
                    style: TextStyle(fontSize: 12, color: muted)),
                const SizedBox(height: 10),
                GradientButton(label: t('mp.bt.verify'), height: 44, onPressed: () async {
                  // In place, then retry (P5.11) — this used to open TOTP enrolment.
                  final ok = await showStepUpSheet(context, ref, reason: t('mp.bt.stepUp'));
                  if (ok) await _send();
                }),
              ]),
            ),
            const SizedBox(height: 12),
          ],

          GradientButton(
            label: t('mp.bt.send', {'amount': amt}),
            icon: Icons.north_east_rounded,
            loading: _sending,
            onPressed: _sending ? null : _send,
          ),
        ]),
      ],
    );
  }
}

/// `etaSeconds` in words.
///
/// The server states a duration; nobody thinks in seconds once past a minute,
/// and "3600 seconds" on a confirm screen reads like a bug. Rounded down
/// deliberately — under-promising an arrival time is the safe direction.
String etaLabel(Translator t, int seconds) {
  if (seconds <= 60) return t('mp.eta.instant');
  if (seconds < 3600) return t('mp.eta.min', {'n': (seconds / 60).round()});
  if (seconds < 86400) {
    final h = (seconds / 3600).floor();
    return h == 1 ? t('mp.eta.hour1') : t('mp.eta.hours', {'n': h});
  }
  final d = (seconds / 86400).floor();
  return d == 1 ? t('mp.eta.day1') : t('mp.eta.days', {'n': d});
}

class _Line extends StatelessWidget {
  const _Line(this.label, this.value, this.muted, {this.bold = false});
  final String label;
  final String value;
  final Color? muted;
  final bool bold;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 5),
      child: Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
        Text(label, style: TextStyle(fontSize: 13, color: muted)),
        Text(value,
            style: TextStyle(fontSize: 13, fontWeight: bold ? FontWeight.w800 : FontWeight.w600)),
      ]),
    );
  }
}

class _RailTile extends ConsumerWidget {
  const _RailTile({
    required this.rail,
    required this.asset,
    required this.selected,
    required this.enabled,
    required this.onTap,
  });

  final RailOption rail;
  final String asset;
  final bool selected;
  final bool enabled;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final primary = Theme.of(context).colorScheme.primary;
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.65);
    return Opacity(
      opacity: enabled ? 1 : 0.45,
      child: Card(
        elevation: 0,
        margin: const EdgeInsets.only(bottom: 10),
        color: selected ? primary.withValues(alpha: 0.08) : null,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(16),
          side: BorderSide(color: primary.withValues(alpha: selected ? 0.45 : 0.10)),
        ),
        child: ListTile(
          onTap: enabled ? onTap : null,
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
          leading: Icon(
            selected ? Icons.radio_button_checked_rounded : Icons.radio_button_unchecked_rounded,
            color: selected ? primary : muted,
          ),
          title: Text(
            switch (rail.rail) {
              'instant' => t('mp.bt.rail.instant'),
              'wire' => t('mp.bt.rail.wire'),
              _ => rail.label,
            },
            style: const TextStyle(fontWeight: FontWeight.w700),
          ),
          subtitle: Text(
            enabled
                ? '${etaLabel(t, rail.etaSeconds)} · ${rail.fee == '0' ? t('mp.bt.noFee') : t('mp.bt.feeLine', {'fee': rail.fee, 'asset': asset})}'
                : t('mp.bt.upTo', {'max': rail.maxUsd, 'asset': asset}),
            style: TextStyle(fontSize: 12, color: muted),
          ),
        ),
      ),
    );
  }
}

class _StepBar extends StatelessWidget {
  const _StepBar({required this.index, required this.of});
  final int index;
  final int of;

  @override
  Widget build(BuildContext context) {
    final primary = Theme.of(context).colorScheme.primary;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 20),
      child: Row(children: [
        for (var i = 0; i < of; i++) ...[
          Expanded(
            child: AnimatedContainer(
              duration: const Duration(milliseconds: 260),
              height: 3,
              decoration: BoxDecoration(
                color: i <= index ? primary : primary.withValues(alpha: 0.15),
                borderRadius: BorderRadius.circular(999),
              ),
            ),
          ),
          if (i != of - 1) const SizedBox(width: 6),
        ],
      ]),
    );
  }
}
