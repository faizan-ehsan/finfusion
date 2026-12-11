import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show Clipboard, ClipboardData;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/merchant_repo.dart';
import '../../core/payments_models.dart';
import '../../core/payments_repo.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import '../business/business_widgets.dart';
import '../money/m04_widgets.dart';
import 'activity_screen.dart' show kindIcon, kindLabel, statusLabel;

/// `/activity/:id` — one movement in full (mobile screen 14).
///
/// "Timeline, receipt, repeat, dispute/refund. Notes: share sheet." Both
/// parties, the amounts, where it stands; send again for a payment sent, send it
/// back for one received; and — for a purchase from a FinFusion business — the
/// dispute, opened from here exactly as on the web (screen 15): the merchant
/// service is asked about that one payment (`GET /checkout/my-payments/:id`, a
/// purchase's activity id is the business's payment id), and the action is
/// offered only while the answer allows it.
///
/// The receipt is drawn in the app and copied as text, the way
/// `transfer_status_screen.dart` does it — the PDF needs file plugins this app
/// does not have.
class TransactionScreen extends ConsumerStatefulWidget {
  const TransactionScreen({super.key, required this.id});
  final String id;

  @override
  ConsumerState<TransactionScreen> createState() => _TransactionScreenState();
}

class _TransactionScreenState extends ConsumerState<TransactionScreen> {
  bool _refunding = false;
  String? _refundNote;
  String? _refundError;

  Future<void> _refund(ActivityItem item) async {
    final t = ref.read(tProvider);
    setState(() {
      _refunding = true;
      _refundError = null;
    });
    try {
      final sent = await ref.read(paymentsRepoProvider).refund(item.id);
      ref
        ..invalidate(activityProvider)
        ..invalidate(activityItemProvider(widget.id));
      if (mounted) setState(() => _refundNote = t('tx.refunded', {'amount': money(sent.amount, asset: sent.asset)}));
    } catch (e) {
      if (mounted) setState(() => _refundError = bizError(t, e));
    } finally {
      if (mounted) setState(() => _refunding = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final item = ref.watch(activityItemProvider(widget.id));

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/activity')),
        title: Text(t('tx.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.5,
        child: SafeArea(
          child: item.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(
              child: LoadFailed(message: t('tx.notFound'), onRetry: () => ref.invalidate(activityItemProvider(widget.id))),
            ),
            data: (i) => _body(context, t, i),
          ),
        ),
      ),
    );
  }

  Widget _body(BuildContext context, Translator t, ActivityItem i) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final incoming = i.direction == 'in';
    final settled = RegExp('settled|succeeded|completed', caseSensitive: false).hasMatch(i.status);
    final purchase = i.kind == 'merchant_payment' && !incoming;

    return RefreshIndicator(
      onRefresh: () async {
        ref.invalidate(activityItemProvider(widget.id));
        if (purchase) ref.invalidate(myPaymentProvider(i.id));
      },
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(20, 8, 20, 40),
        children: [
          GlassCard(
            child: Column(children: [
              Icon(kindIcon(i.kind), color: Theme.of(context).colorScheme.primary),
              const SizedBox(height: 6),
              Text(kindLabel(t, i), style: TextStyle(fontSize: 13, color: muted)),
              const SizedBox(height: 4),
              Text(
                '${incoming ? '+' : '−'}${money(i.total, asset: i.asset)}',
                textDirection: TextDirection.ltr,
                style: TextStyle(fontSize: 30, fontWeight: FontWeight.w800, color: incoming ? Colors.green : null),
              ),
              const SizedBox(height: 6),
              Chip(label: Text(statusLabel(t, i.status)), visualDensity: VisualDensity.compact),
              Text(fmtDate(context, i.occurredAt, time: true), style: TextStyle(fontSize: 12, color: muted)),
            ]),
          ),
          const SizedBox(height: 12),
          GlassCard(
            child: Column(children: [
              _Fact(t('tx.from'), i.from.isSelf ? '${i.from.name} ${t('tx.you')}' : i.from.name, detail: i.from.detail),
              _Fact(t('tx.to'), i.to.isSelf ? '${i.to.name} ${t('tx.you')}' : i.to.name, detail: i.to.detail),
              if (i.note != null && i.note!.isNotEmpty) _Fact(t('tx.note'), i.note!),
              _Fact(t('tx.amount'), money(i.amount, asset: i.asset), ltr: true),
              _Fact(t('tx.fee'), money(i.fee, asset: i.asset), ltr: true),
              _Fact(t('tx.reference'), i.id.split('-').first.toUpperCase(), ltr: true),
              if (i.entryId != null) _Fact(t('tx.ledger'), i.entryId!, ltr: true, small: true),
            ]),
          ),
          if (purchase) ...[const SizedBox(height: 12), _PurchasePanel(paymentId: i.id)],
          const SizedBox(height: 16),
          OutlinedButton.icon(
            key: const Key('tx-receipt'),
            onPressed: () => _showReceipt(context, t, i),
            icon: const Icon(Icons.receipt_long_rounded),
            label: Text(t('tx.receipt')),
          ),
          if (i.kind == 'payment' && !incoming) ...[
            const SizedBox(height: 8),
            OutlinedButton.icon(
              onPressed: () => context.go(
                  '/pay/send?to=${Uri.encodeQueryComponent(i.to.detail != null && i.to.detail!.startsWith('@') ? i.to.detail! : i.to.name)}'),
              icon: const Icon(Icons.replay_rounded),
              label: Text(t('tx.sendAgain')),
            ),
          ],
          // Sending a received payment back runs the ordinary send path in
          // reverse, so the money has to have arrived; the server derives the
          // idempotency key from the payment, so a double tap replays.
          if (i.kind == 'payment' && incoming && settled) ...[
            const SizedBox(height: 8),
            OutlinedButton.icon(
              onPressed: _refunding ? null : () => _refund(i),
              icon: _refunding
                  ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                  : const Icon(Icons.undo_rounded),
              label: Text(t('tx.refund', {'amount': money(i.amount, asset: i.asset)})),
            ),
            if (_refundNote != null)
              Semantics(liveRegion: true, child: Padding(padding: const EdgeInsets.only(top: 8), child: Text(_refundNote!))),
            if (_refundError != null) ErrorBanner(_refundError!),
          ],
        ],
      ),
    );
  }

  void _showReceipt(BuildContext context, Translator t, ActivityItem i) {
    final lines = [
      t('tx.receiptHeading'),
      '',
      '${t('tx.from')}: ${i.from.name}${i.from.detail != null ? ' (${i.from.detail})' : ''}',
      '${t('tx.to')}: ${i.to.name}${i.to.detail != null ? ' (${i.to.detail})' : ''}',
      '${t('tx.amount')}: ${money(i.amount, asset: i.asset)}',
      '${t('tx.fee')}: ${money(i.fee, asset: i.asset)}',
      '${t('tx.total')}: ${money(i.total, asset: i.asset)}',
      '${t('tx.status')}: ${statusLabel(t, i.status)}',
      '${t('tx.when')}: ${fmtDate(context, i.occurredAt, time: true)}',
      if (i.note != null && i.note!.isNotEmpty) '${t('tx.note')}: ${i.note}',
      '',
      '${t('tx.reference')}: ${i.id}',
    ];
    final text = lines.join('\n');
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      isScrollControlled: true,
      builder: (sheet) => Padding(
        padding: const EdgeInsets.fromLTRB(20, 0, 20, 24),
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(t('tx.receipt'), style: Theme.of(sheet).textTheme.titleLarge?.copyWith(fontWeight: FontWeight.w800)),
          const SizedBox(height: 12),
          SelectableText(text, style: const TextStyle(fontSize: 13, height: 1.5)),
          const SizedBox(height: 16),
          GradientButton(
            label: t('tx.copyReceipt'),
            icon: Icons.copy_rounded,
            onPressed: () async {
              await Clipboard.setData(ClipboardData(text: text));
              if (sheet.mounted) {
                ScaffoldMessenger.of(sheet).showSnackBar(SnackBar(content: Text(t('tx.copied'))));
              }
            },
          ),
        ]),
      ),
    );
  }
}

/// A purchase from a business: the dispute, while one can be opened; the open
/// one once there is one; and plainly why not otherwise.
class _PurchasePanel extends ConsumerWidget {
  const _PurchasePanel({required this.paymentId});
  final String paymentId;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final p = ref.watch(myPaymentProvider(paymentId));
    return p.when(
      loading: () => const Padding(padding: EdgeInsets.all(12), child: LinearProgressIndicator()),
      error: (e, _) => LoadFailed(message: apiErrorMessage(e), onRetry: () => ref.invalidate(myPaymentProvider(paymentId))),
      data: (payment) {
        if (payment == null) return const SizedBox.shrink();
        final windowEnds = DateTime.tryParse(payment.disputeWindowEndsAt ?? '');
        final windowClosed = windowEnds != null && windowEnds.isBefore(DateTime.now());
        final left = minorOf(payment.disputable ?? '0', 8) != null;
        final refunded = minorOf(payment.refunded ?? '0', 8) != null;
        return GlassCard(
          key: const Key('purchase-panel'),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(children: [
              Icon(Icons.shopping_bag_rounded, color: Theme.of(context).colorScheme.primary),
              const SizedBox(width: 10),
              Expanded(
                child: Text(t('tx.purchaseTitle', {'name': payment.merchant.name}),
                    style: const TextStyle(fontWeight: FontWeight.w700)),
              ),
            ]),
            if (payment.description != null) Text(payment.description!, style: TextStyle(fontSize: 13, color: muted)),
            if (refunded)
              Text(t('tx.refundedPart', {'amount': money(payment.refunded!, asset: payment.asset)}),
                  style: const TextStyle(fontSize: 13, color: Colors.green)),
            const Divider(height: 20),
            if (payment.dispute != null)
              Wrap(crossAxisAlignment: WrapCrossAlignment.center, spacing: 8, runSpacing: 4, children: [
                Text(t('tx.disputing')),
                DisputeStateChip(payment.dispute!.state),
                TextButton(
                  key: const Key('view-dispute'),
                  onPressed: () => context.go('/disputes/${payment.dispute!.id}'),
                  child: Text(t('biz.viewDispute')),
                ),
              ])
            else if (windowClosed)
              Text(t('tx.windowClosed', {'date': fmtDate(context, payment.disputeWindowEndsAt)}), style: TextStyle(color: muted))
            else if (!left)
              Text(t('tx.nothingLeft'), style: TextStyle(color: muted))
            else ...[
              Text(t('tx.disputeBody', {'date': fmtDate(context, payment.disputeWindowEndsAt)}), style: TextStyle(fontSize: 13, color: muted)),
              const SizedBox(height: 10),
              Wrap(spacing: 8, runSpacing: 8, crossAxisAlignment: WrapCrossAlignment.center, children: [
                OutlinedButton.icon(
                  key: const Key('open-dispute'),
                  style: compactButton,
                  onPressed: () => showOpenDisputeSheet(context, payment),
                  icon: const Icon(Icons.report_gmailerrorred_rounded),
                  label: Text(t('tx.dispute')),
                ),
                TextButton(onPressed: () => context.go('/disputes'), child: Text(t('tx.allDisputes'))),
              ]),
            ],
          ]),
        );
      },
    );
  }
}

class _Fact extends StatelessWidget {
  const _Fact(this.label, this.value, {this.detail, this.ltr = false, this.small = false});
  final String label;
  final String value;
  final String? detail;
  final bool ltr;
  final bool small;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 5),
      child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Expanded(flex: 2, child: Text(label, style: TextStyle(fontSize: 13, color: muted))),
        Expanded(
          flex: 3,
          child: Column(crossAxisAlignment: CrossAxisAlignment.end, children: [
            Text(value,
                textAlign: TextAlign.end,
                textDirection: ltr ? TextDirection.ltr : null,
                style: TextStyle(fontWeight: FontWeight.w600, fontSize: small ? 11 : 14)),
            if (detail != null)
              Text(detail!, textDirection: TextDirection.ltr, style: TextStyle(fontSize: 12, color: muted)),
          ]),
        ),
      ]),
    );
  }
}
