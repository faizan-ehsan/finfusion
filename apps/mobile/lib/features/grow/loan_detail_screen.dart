import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/api_client.dart';
import '../../core/growth_models.dart';
import '../../core/growth_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../core/payments_repo.dart' show newIdempotencyKey;
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';
import 'grow_widgets.dart';

/// Screen 48 — one loan: what is owed, the two installments, paying the next
/// one or all of it early (after a confirmation), the repayments, and what
/// overdue and default mean, said plainly.
class LoanDetailScreen extends ConsumerStatefulWidget {
  const LoanDetailScreen({super.key, required this.id});
  final String id;
  @override
  ConsumerState<LoanDetailScreen> createState() => _LoanDetailScreenState();
}

class _LoanDetailScreenState extends ConsumerState<LoanDetailScreen> {
  bool _busy = false;
  (String, bool)? _msg;
  String? _key;

  Future<void> _repay(Translator t, Loan l, String mode) async {
    final amount = mode == 'full' ? l.outstanding : (l.nextInstallment?.amount ?? l.outstanding);
    final ok = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text(t(mode == 'full' ? 'g.loan.confirmAll' : 'g.loan.confirmNext')),
        content: Text(t('g.loan.confirmBody', {'amount': amount})),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: Text(t('g.cancel'))),
          FilledButton(onPressed: () => Navigator.pop(c, true), child: Text(t('g.loan.confirmAction'))),
        ],
      ),
    );
    if (ok != true) return;
    _key ??= newIdempotencyKey('repay');
    setState(() {
      _busy = true;
      _msg = null;
    });
    try {
      final after = await ref.read(growthRepoProvider).repay(l.id, mode, idempotencyKey: _key!);
      _key = null;
      _msg = (
        after.status == 'repaid' || after.status == 'recovered'
            ? t('g.loan.closedDone')
            : t('g.loan.repaidDone', {'outstanding': after.outstanding}),
        true
      );
      ref
        ..invalidate(loanProvider(widget.id))
        ..invalidate(eligibilityProvider)
        ..invalidate(loansProvider);
    } catch (e) {
      _key = null;
      _msg = (apiErrorMessage(e), false);
    }
    if (mounted) setState(() => _busy = false);
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final loan = ref.watch(loanProvider(widget.id));
    return GrowPage(
      title: t('g.loan.detail'),
      back: '/loans',
      onRefresh: () async => ref.invalidate(loanProvider(widget.id)),
      children: asyncList<Loan>(loan, () => ref.invalidate(loanProvider(widget.id)), (l) {
        final paid = (double.tryParse(l.total) ?? 0) + (double.tryParse(l.lateFeeDue) ?? 0) - (double.tryParse(l.outstanding) ?? 0);
        final max = (double.tryParse(l.total) ?? 0) + (double.tryParse(l.lateFeeDue) ?? 0);
        final open = const {'active', 'overdue', 'defaulted'}.contains(l.status);
        final next = l.nextInstallment;
        final canPayNext = next != null && (double.tryParse(l.outstanding) ?? 0) > (double.tryParse(next.amount) ?? 0);
        return [
          GlassCard(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Row(children: [
                Expanded(child: Text(t('g.loan.outstanding'))),
                StatusChip(l.status),
              ]),
              Text(pkr(l.outstanding), style: const TextStyle(fontSize: 30, fontWeight: FontWeight.w800)),
              const SizedBox(height: 8),
              ProgressLine(value: paid, max: max, label: t('g.loan.repaidOf', {'paid': paid.toStringAsFixed(2), 'total': l.total})),
              const SizedBox(height: 4),
              Text(t('g.loan.repaidOf', {'paid': paid.toStringAsFixed(2), 'total': l.total}), style: const TextStyle(fontSize: 12)),
              if (open) ...[
                const SizedBox(height: 12),
                if (next != null && canPayNext)
                  GradientButton(
                    key: const Key('loan-pay-next'),
                    label: t('g.loan.payNext', {'amount': next.amount}),
                    loading: _busy,
                    onPressed: () => _repay(t, l, 'installment'),
                  ),
                const SizedBox(height: 8),
                OutlinedButton(
                  key: const Key('loan-pay-all'),
                  onPressed: _busy ? null : () => _repay(t, l, 'full'),
                  child: Text(t('g.loan.payAll', {'amount': l.outstanding})),
                ),
              ],
              if (_msg != null) FormMessage(text: _msg!.$1, ok: _msg!.$2),
            ]),
          ),
          if (l.status == 'overdue') ...[
            SectionLabel(t('g.loan.overdueTitle')),
            Text('${t('g.loan.overdueBody', {'fee': l.lateFeeDue})} ${shortDate(l.defaultAt)}'),
          ],
          if (l.status == 'defaulted') ...[
            SectionLabel(t('g.loan.defaultedTitle')),
            Text(t('g.loan.defaultedBody', {'amount': l.writtenOff})),
          ],
          if (l.status == 'recovered') ...[
            SectionLabel(t('g.loan.recoveredTitle')),
            Text(t('g.loan.recoveredBody')),
          ],
          SectionLabel(t('g.loan.schedule')),
          if (l.dayLengthSeconds < 86400)
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Text(t('g.loan.sandboxClock', {'seconds': l.dayLengthSeconds}), style: const TextStyle(fontSize: 12)),
            ),
          for (final i in l.installments)
            LineItem(
              title: '${t('g.loan.col.seq')} ${i.seq} · ${pkr(i.amount)}',
              subtitle: '${t('g.loan.col.due')} ${shortDate(i.dueAt)}'
                  '${(double.tryParse(i.lateFee) ?? 0) > 0 ? ' · ${t('g.loan.col.lateFee')} ${pkr(i.lateFee)}' : ''}',
              trailing: StatusChip(i.status),
            ),
          SectionLabel(t('g.loan.details')),
          LineItem(title: t('g.loan.principal'), trailing: Text(pkr(l.principal))),
          LineItem(title: t('g.loan.chargeLabel'), trailing: Text(pkr(l.charge))),
          LineItem(title: t('g.loan.repayTotal'), trailing: Text(pkr(l.total))),
          if (l.disbursedAt != null) LineItem(title: t('g.loan.disbursed'), trailing: Text(shortDate(l.disbursedAt!))),
          LineItem(title: t('g.loan.finalDue'), trailing: Text(shortDate(l.dueAt))),
          SectionLabel(t('g.loan.repayments')),
          if (l.repayments.isEmpty) Text(t('g.loan.noRepayments')),
          for (final r in l.repayments)
            LineItem(
              title: pkr(r.amount),
              subtitle: '${shortDate(r.createdAt)}${r.afterWriteOff ? ' · ${t('g.loan.afterWriteOff')}' : ''}',
              trailing: StatusChip(r.status),
            ),
        ];
      }),
    );
  }
}
