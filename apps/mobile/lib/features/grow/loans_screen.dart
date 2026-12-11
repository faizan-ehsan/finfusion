import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/growth_models.dart';
import '../../core/growth_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/payments_repo.dart' show newIdempotencyKey;
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';
import 'grow_widgets.dart';

/// Screen 47 — the nano-loan: the score with every factor, the reasons when
/// it says no, the offer with the two installments for the amount typed, the
/// terms in plain words, and the loans already taken. One loan at a time.
class LoansScreen extends ConsumerStatefulWidget {
  const LoansScreen({super.key});
  @override
  ConsumerState<LoansScreen> createState() => _LoansScreenState();
}

class _LoansScreenState extends ConsumerState<LoansScreen> {
  final _amount = TextEditingController();
  bool _agree = false;
  bool _busy = false;
  String? _error;
  String? _key;

  @override
  void dispose() {
    _amount.dispose();
    super.dispose();
  }

  int _minor(String v) => ((double.tryParse(v.trim()) ?? 0) * 100).round();

  bool _valid(Eligibility e) =>
      RegExp(r'^\d{1,7}(\.\d{1,2})?$').hasMatch(_amount.text.trim()) &&
      _minor(_amount.text) >= _minor(e.offer.min) &&
      _minor(_amount.text) <= _minor(e.limit);

  Future<void> _apply() async {
    _key ??= newIdempotencyKey('loan');
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final loan = await ref.read(growthRepoProvider).apply(_amount.text.trim(), idempotencyKey: _key!);
      _key = null;
      ref
        ..invalidate(eligibilityProvider)
        ..invalidate(loansProvider);
      if (mounted) context.go('/loans/${loan.id}');
    } catch (e) {
      _key = null;
      if (mounted) setState(() => _error = apiErrorMessage(e));
    }
    if (mounted) setState(() => _busy = false);
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final english = ref.watch(localeProvider).languageCode == 'en';
    final elig = ref.watch(eligibilityProvider);
    final loans = ref.watch(loansProvider);
    void refresh() => ref
      ..invalidate(eligibilityProvider)
      ..invalidate(loansProvider);
    return GrowPage(
      title: t('g.loan.title'),
      intro: t('g.loan.intro'),
      onRefresh: () async => refresh(),
      children: [
        ...asyncList<Eligibility>(elig, refresh, (e) {
          final principal = _minor(_amount.text);
          final charge = (principal * e.offer.chargePercent / 100).round();
          final total = principal + charge;
          final first = total ~/ 2;
          String rs(int minor) => (minor / 100).toStringAsFixed(2);
          return [
            if (e.openLoan != null)
              LineItem(
                key: const Key('loan-open'),
                icon: Icons.payments_outlined,
                title: '${t('g.loan.open')} · ${pkr(e.openLoan!.outstanding)}',
                subtitle: e.openLoan!.nextInstallment == null
                    ? null
                    : '${t('g.loan.nextDue', {'amount': e.openLoan!.nextInstallment!.amount})} ${shortDate(e.openLoan!.nextInstallment!.dueAt)}',
                trailing: StatusChip(e.openLoan!.status),
                onTap: () => context.go('/loans/${e.openLoan!.id}'),
              ),
            SectionLabel(t('g.loan.score')),
            GlassCard(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Row(children: [
                  Text('${e.score}', style: const TextStyle(fontSize: 34, fontWeight: FontWeight.w800)),
                  const SizedBox(width: 12),
                  Expanded(
                      child: Text(t('g.loan.band', {'band': e.band == 'ineligible' ? t('g.loan.bandNone') : e.band}))),
                ]),
                const SizedBox(height: 8),
                ProgressLine(value: (e.score - 300).toDouble(), max: 550, label: t('g.loan.scoreOf', {'score': e.score})),
                const SizedBox(height: 6),
                Text('${t('g.loan.limit')}: ${pkr(e.limit)}', style: const TextStyle(fontWeight: FontWeight.w700)),
                const SizedBox(height: 8),
                Text(t('g.loan.scoreHint'), style: const TextStyle(fontSize: 12)),
              ]),
            ),
            const SizedBox(height: 8),
            for (final f in e.factors)
              LineItem(
                title: t('g.loan.factor.${f.key}'),
                subtitle: english ? f.detail : null,
                trailing: Text(f.points > 0 ? '+${f.points}' : '${f.points}',
                    style: TextStyle(
                        fontWeight: FontWeight.w800,
                        color: f.points > 0 ? Colors.green.shade600 : (f.points < 0 ? Theme.of(context).colorScheme.error : null))),
              ),
            if (!e.eligible && e.openLoan == null) ...[
              SectionLabel(t('g.loan.notYet')),
              for (final r in (e.reasons.isEmpty ? ['score_too_low'] : e.reasons)) Text('• ${t('g.loan.reason.$r')}'),
              if (e.reasons.contains('kyc_required'))
                TextButton(onPressed: () => context.go('/kyc/document'), child: Text(t('g.onboard.kycAction'))),
            ],
            if (e.eligible) ...[
              SectionLabel(t('g.loan.offer')),
              Text(t('g.loan.offerHint', {'min': e.offer.min, 'max': e.limit}), style: const TextStyle(fontSize: 12)),
              const SizedBox(height: 8),
              GlassField(
                key: const Key('loan-amount'),
                controller: _amount,
                label: t('g.loan.amount'),
                keyboardType: const TextInputType.numberWithOptions(decimal: true),
                ltr: true,
                onChanged: (_) => setState(() {}),
              ),
              if (_valid(e)) ...[
                const SizedBox(height: 10),
                GlassCard(
                  child: Column(children: [
                    _Row(t('g.loan.youGet'), pkr(_amount.text.trim())),
                    _Row(t('g.loan.charge', {'percent': e.offer.chargePercent}), pkr(rs(charge))),
                    _Row(t('g.loan.repayTotal'), pkr(rs(total)), bold: true),
                    _Row(t('g.loan.inst', {'seq': 1, 'days': e.offer.termDays ~/ 2}), pkr(rs(first))),
                    _Row(t('g.loan.inst', {'seq': 2, 'days': e.offer.termDays}), pkr(rs(total - first))),
                  ]),
                ),
              ],
              if (e.offer.accelerated)
                Padding(
                  padding: const EdgeInsets.only(top: 8),
                  child: Text(t('g.loan.sandboxClock', {'seconds': e.offer.dayLengthSeconds}), style: const TextStyle(fontSize: 12)),
                ),
              SectionLabel(t('g.loan.terms')),
              Text('• ${t('g.loan.term1', {'days': e.offer.termDays, 'percent': e.offer.chargePercent})}'),
              Text('• ${t('g.loan.term2', {'fee': e.offer.lateFee})}'),
              Text('• ${t('g.loan.term3', {'days': e.offer.defaultAfterDays})}'),
              Text('• ${t('g.loan.term4')}'),
              CheckboxListTile(
                key: const Key('loan-agree'),
                contentPadding: EdgeInsets.zero,
                value: _agree,
                onChanged: (v) => setState(() => _agree = v ?? false),
                title: Text(t('g.loan.agree')),
                controlAffinity: ListTileControlAffinity.leading,
              ),
              GradientButton(
                label: t('g.loan.take', {'amount': _valid(e) ? _amount.text.trim() : '—'}),
                loading: _busy,
                onPressed: _valid(e) && _agree ? _apply : null,
              ),
              if (_error != null) FormMessage(text: _error!, ok: false),
            ],
          ];
        }),
        SectionLabel(t('g.loan.history')),
        ...asyncList<List<Loan>>(loans, refresh, (rows) => [
              if (rows.isEmpty) Text(t('g.loan.noHistory')),
              for (final l in rows)
                LineItem(
                  title: pkr(l.principal),
                  subtitle: shortDate(l.createdAt),
                  trailing: StatusChip(l.status),
                  onTap: () => context.go('/loans/${l.id}'),
                ),
            ]),
      ],
    );
  }
}

class _Row extends StatelessWidget {
  const _Row(this.label, this.value, {this.bold = false});
  final String label;
  final String value;
  final bool bold;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.symmetric(vertical: 3),
        child: Row(children: [
          Expanded(child: Text(label)),
          Text(value, style: TextStyle(fontWeight: bold ? FontWeight.w800 : FontWeight.w500)),
        ]),
      );
}
