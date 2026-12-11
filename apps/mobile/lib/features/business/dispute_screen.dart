import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/merchant_models.dart';
import '../../core/merchant_repo.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';
import 'business_widgets.dart';

/// `/disputes/:id` — one dispute, as the customer sees it (M06, P6.11).
///
/// Where it stands (who is waiting on whom, and until when — or what was
/// decided and why), what it is about, the thread with the business, and what
/// the customer may do now. The controls come from the dispute's `actions`, never
/// from guessing at its state: a chargeback cannot be withdrawn here, and a
/// decided dispute takes no more messages.
///
/// Files: the thread shows every file either side added, by name and size; the
/// phone adds messages but not files. Picking a file needs a plugin this app does
/// not have (the same limit that keeps receipts as text), so the screen says so
/// and points to the web, where the same thread takes PDFs and photos.
class DisputeScreen extends ConsumerStatefulWidget {
  const DisputeScreen({super.key, required this.id});
  final String id;

  @override
  ConsumerState<DisputeScreen> createState() => _DisputeScreenState();
}

class _DisputeScreenState extends ConsumerState<DisputeScreen> {
  final _message = TextEditingController();
  bool _busy = false;
  String? _error;
  String? _notice;

  @override
  void dispose() {
    _message.dispose();
    super.dispose();
  }

  Future<void> _send() async {
    final t = ref.read(tProvider);
    final text = _message.text.trim();
    if (text.isEmpty) return;
    setState(() {
      _busy = true;
      _error = null;
      _notice = null;
    });
    try {
      await ref.read(merchantRepoProvider).disputeMessage(widget.id, text);
      _message.clear();
      ref.invalidate(myDisputeProvider(widget.id));
      if (mounted) setState(() => _notice = t('biz.thread.sent'));
    } catch (e) {
      if (mounted) setState(() => _error = bizError(t, e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _withdraw(String name) async {
    final t = ref.read(tProvider);
    final sure = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text(t('biz.withdraw.title')),
        content: Text(t('biz.withdraw.body', {'name': name})),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: Text(t('action.cancel'))),
          DialogAction(key: const Key('confirm-withdraw'), danger: true, onPressed: () => Navigator.pop(c, true), label: t('biz.withdraw.action')),
        ],
      ),
    );
    if (sure != true) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await ref.read(merchantRepoProvider).withdrawDispute(widget.id);
      ref.invalidate(myDisputeProvider(widget.id));
      if (mounted) setState(() => _notice = t('biz.withdraw.done'));
    } catch (e) {
      if (mounted) setState(() => _error = bizError(t, e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final dispute = ref.watch(myDisputeProvider(widget.id));
    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/disputes')),
        title: Text(t('biz.disputes.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.5,
        child: SafeArea(
          child: dispute.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(child: LoadFailed(message: t('biz.dispute.notFound'), onRetry: () => ref.invalidate(myDisputeProvider(widget.id)))),
            data: (d) => _body(context, t, d),
          ),
        ),
      ),
    );
  }

  Widget _body(BuildContext context, Translator t, CustomerDisputeDetail d) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final name = d.merchant?.name ?? t('biz.aBusiness');
    final canWrite = d.actions.contains('respond');
    return RefreshIndicator(
      onRefresh: () async => ref.invalidate(myDisputeProvider(widget.id)),
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(20, 8, 20, 40),
        children: [
          Text(t('biz.dispute.withName', {'name': name}), style: Theme.of(context).textTheme.titleLarge?.copyWith(fontWeight: FontWeight.w800)),
          const SizedBox(height: 12),
          GlassCard(
            child: Column(children: [
              Text(money(d.amount, asset: d.asset), textDirection: TextDirection.ltr, style: const TextStyle(fontSize: 28, fontWeight: FontWeight.w800)),
              const SizedBox(height: 6),
              DisputeStateChip(d.state),
              Text(disputeReasonLabel(t, d.reasonCode), style: TextStyle(fontSize: 13, color: muted)),
            ]),
          ),
          const SizedBox(height: 12),
          _Standing(d: d, name: name),
          const SizedBox(height: 12),
          GlassCard(
            child: Column(children: [
              _Fact(t('biz.dispute.payment'), money(d.payment.amount ?? '0', asset: d.asset)),
              _Fact(t('biz.dispute.paidOn'), fmtDate(context, d.payment.paidAt, time: true)),
              _Fact(
                t('biz.dispute.paidWith'),
                d.payment.method == 'wallet' ? t('biz.wallet') : t('biz.card', {'last4': d.payment.card?.last4 ?? '????'}),
              ),
              if (d.payment.description != null) _Fact(t('biz.dispute.for'), d.payment.description!),
              _Fact(t('biz.dispute.openedOn'), fmtDate(context, d.createdAt, time: true)),
              if (d.source == 'chargeback') _Fact(t('biz.dispute.via'), t('biz.dispute.viaCard')),
            ]),
          ),
          const SizedBox(height: 8),
          GlassCard(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(t('biz.dispute.yourWords'), style: TextStyle(fontSize: 12, color: muted)),
              const SizedBox(height: 4),
              Text(d.reason),
            ]),
          ),
          const SizedBox(height: 18),
          Text(t('biz.thread.title').toUpperCase(),
              style: TextStyle(fontSize: 11, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted)),
          Text(t('biz.thread.body', {'name': name}), style: TextStyle(fontSize: 12, color: muted)),
          const SizedBox(height: 8),
          for (final item in d.thread) _ThreadItem(item: item, name: name),
          const SizedBox(height: 12),
          if (canWrite) ...[
            TextField(
              key: const Key('dispute-message'),
              controller: _message,
              minLines: 2,
              maxLines: 6,
              maxLength: 4000,
              onChanged: (_) => setState(() {}),
              decoration: InputDecoration(labelText: t('biz.thread.message'), helperText: t('biz.thread.messageHint')),
            ),
            Text(t('biz.thread.filesOnWeb'), style: TextStyle(fontSize: 12, color: muted)),
            const SizedBox(height: 10),
            GradientButton(
              key: const Key('dispute-send'),
              label: t('biz.thread.send'),
              icon: Icons.send_rounded,
              loading: _busy,
              onPressed: _busy || _message.text.trim().isEmpty ? null : _send,
            ),
          ] else
            Text(d.active ? t('biz.thread.wait') : t('biz.thread.closed'), style: TextStyle(color: muted)),
          if (_notice != null)
            Semantics(liveRegion: true, child: Padding(padding: const EdgeInsets.only(top: 10), child: Text(_notice!))),
          if (_error != null) ...[const SizedBox(height: 10), ErrorBanner(_error!)],
          if (d.actions.contains('withdraw')) ...[
            const SizedBox(height: 22),
            Text(t('biz.withdraw.hint', {'name': name}), style: TextStyle(fontSize: 12, color: muted)),
            TextButton.icon(
              key: const Key('withdraw-dispute'),
              onPressed: _busy ? null : () => _withdraw(name),
              icon: Icon(Icons.undo_rounded, color: Theme.of(context).colorScheme.error),
              label: Text(t('biz.withdraw.action'), style: TextStyle(color: Theme.of(context).colorScheme.error)),
            ),
          ],
          if (d.active && d.source == 'chargeback') ...[
            const SizedBox(height: 12),
            Text(t('biz.dispute.chargebackNote'), style: TextStyle(fontSize: 12, color: muted)),
          ],
        ],
      ),
    );
  }
}

/// Who is waiting on whom — or, once decided, what was decided and why.
class _Standing extends ConsumerWidget {
  const _Standing({required this.d, required this.name});
  final CustomerDisputeDetail d;
  final String name;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final (IconData icon, Color color, String title, List<String> lines) = switch (d.state) {
      'lost' => (
          Icons.check_circle_rounded,
          Colors.green,
          t('biz.outcome.lost'),
          [
            t('biz.outcome.lostBody', {'amount': money(d.repaid, asset: d.asset)}),
            if (d.decidedBy == 'merchant') t('biz.outcome.byMerchant', {'name': name}),
            if (d.decidedBy == 'deadline') t('biz.outcome.byDeadline', {'name': name}),
            if (d.decidedBy == 'platform') t('biz.outcome.byPlatform'),
          ]
        ),
      'won' => (Icons.cancel_rounded, Theme.of(context).colorScheme.outline, t('biz.outcome.won', {'name': name}), [t('biz.outcome.wonBody')]),
      'withdrawn' => (
          Icons.undo_rounded,
          Theme.of(context).colorScheme.outline,
          t('biz.outcome.withdrawn'),
          [t('biz.outcome.withdrawnBody', {'name': name})]
        ),
      'review' => (
          Icons.gavel_rounded,
          Colors.indigo,
          t('biz.disputeState.review'),
          [t('biz.standing.reviewing', {'name': name}), t('biz.standing.held', {'amount': money(d.amount, asset: d.asset), 'name': name})]
        ),
      _ => (
          Icons.schedule_rounded,
          Colors.orange,
          t('biz.disputeState.${d.state}'),
          [
            t('biz.standing.dueBy', {'name': name, 'date': fmtDate(context, d.evidenceDueAt, time: true)}),
            t('biz.standing.held', {'amount': money(d.amount, asset: d.asset), 'name': name}),
          ]
        ),
    };
    return Semantics(
      liveRegion: true,
      child: Container(
        key: const Key('dispute-standing'),
        padding: const EdgeInsets.all(14),
        decoration: BoxDecoration(
          color: color.withValues(alpha: 0.08),
          borderRadius: BorderRadius.circular(14),
          border: Border.all(color: color.withValues(alpha: 0.35)),
        ),
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Icon(icon, color: color),
          const SizedBox(width: 10),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(title, style: const TextStyle(fontWeight: FontWeight.w700)),
              for (final l in lines) Padding(padding: const EdgeInsets.only(top: 2), child: Text(l, style: const TextStyle(fontSize: 13))),
              if (d.decisionNote != null && d.decisionNote!.isNotEmpty) ...[
                const SizedBox(height: 8),
                Text(t('biz.outcome.note'), style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w700)),
                Text(d.decisionNote!, style: const TextStyle(fontSize: 13)),
              ],
            ]),
          ),
        ]),
      ),
    );
  }
}

class _ThreadItem extends ConsumerWidget {
  const _ThreadItem({required this.item, required this.name});
  final DisputeItem item;
  final String name;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    if (item.kind == 'state') {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 6),
        child: Row(children: [
          const Expanded(child: Divider()),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 8),
            child: Text('${t('biz.event.${item.state?.to ?? 'open'}')} · ${fmtDate(context, item.createdAt, time: true)}',
                style: TextStyle(fontSize: 11, color: muted)),
          ),
          const Expanded(child: Divider()),
        ]),
      );
    }
    final mine = item.party == 'customer';
    final who = switch (item.party) {
      'customer' => t('biz.party.you'),
      'merchant' => name,
      'platform' => t('biz.party.platform'),
      _ => t('biz.party.system'),
    };
    return Align(
      alignment: mine ? AlignmentDirectional.centerEnd : AlignmentDirectional.centerStart,
      child: Container(
        constraints: BoxConstraints(maxWidth: MediaQuery.sizeOf(context).width * 0.8),
        margin: const EdgeInsets.symmetric(vertical: 4),
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        decoration: BoxDecoration(
          color: mine ? Theme.of(context).colorScheme.primary.withValues(alpha: 0.12) : Theme.of(context).colorScheme.surface.withValues(alpha: 0.8),
          borderRadius: BorderRadius.circular(14),
        ),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(who, style: TextStyle(fontSize: 11, fontWeight: FontWeight.w700, color: muted)),
          if (item.body != null && item.body!.isNotEmpty) Text(item.body!),
          if (item.kind == 'file' && item.file != null)
            Row(mainAxisSize: MainAxisSize.min, children: [
              const Icon(Icons.attach_file_rounded, size: 16),
              Flexible(child: Text(item.file!.name ?? t('biz.thread.file'), textDirection: TextDirection.ltr, overflow: TextOverflow.ellipsis)),
              if (item.file!.size != null)
                Text(' ${t('biz.thread.kb', {'size': (item.file!.size! / 1024).ceil()})}', style: TextStyle(fontSize: 11, color: muted)),
            ]),
          Text(fmtDate(context, item.createdAt, time: true), style: TextStyle(fontSize: 10, color: muted)),
        ]),
      ),
    );
  }
}

class _Fact extends StatelessWidget {
  const _Fact(this.label, this.value);
  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Expanded(flex: 2, child: Text(label, style: TextStyle(fontSize: 13, color: muted))),
        Expanded(flex: 3, child: Text(value, textAlign: TextAlign.end, style: const TextStyle(fontWeight: FontWeight.w600))),
      ]),
    );
  }
}
