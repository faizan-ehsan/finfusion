import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/money_repo.dart';
import '../../core/payments_models.dart';
import '../../core/payments_repo.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import 'bank_transfer_screen.dart' show etaLabel;
import 'pay_widgets.dart';

/// `/pay/transfers/:id` — where did my money go (mobile screen 26).
///
/// ## The screen people open when they are worried
///
/// Nobody visits this happy. They come because money left an hour ago and has
/// not arrived, so the screen has to answer three questions without being
/// asked: where is it, when will it land, and can I stop it.
///
/// The timeline is the answer to the first, `etaAt` to the second, and the
/// cancel button to the third — present *only* while `initiated`, because past
/// that the rail holds the instruction and offering a button that will fail is
/// worse than offering none.
///
/// ## Why it polls
///
/// A transfer changes state on the server's clock, not on a user action. Without
/// polling this screen shows `initiated` forever while the money is long since
/// settled, and the user reloads the app to find out — which is the same thing,
/// done manually, badly.
class TransferStatusScreen extends ConsumerStatefulWidget {
  const TransferStatusScreen({super.key, required this.id});
  final String id;

  @override
  ConsumerState<TransferStatusScreen> createState() => _TransferStatusScreenState();
}

class _TransferStatusScreenState extends ConsumerState<TransferStatusScreen> {
  Transfer? _t;
  String? _error;
  bool _cancelling = false;
  Timer? _poll;

  static const _terminal = {'settled', 'failed', 'cancelled', 'returned'};

  @override
  void initState() {
    super.initState();
    _load();
    // Five seconds is a compromise: fast enough that "sent" appears while the
    // user is still looking, slow enough not to hammer the service. It stops at
    // a terminal state — a settled transfer will not settle harder.
    _poll = Timer.periodic(const Duration(seconds: 5), (t) {
      if (_t != null && _terminal.contains(_t!.status)) {
        t.cancel();
        return;
      }
      _load(quiet: true);
    });
  }

  @override
  void dispose() {
    _poll?.cancel();
    super.dispose();
  }

  Future<void> _load({bool quiet = false}) async {
    try {
      final t = await ref.read(paymentsRepoProvider).transfer(widget.id);
      if (!mounted) return;
      // A status change means the balance moved too.
      final changed = _t?.status != t.status;
      setState(() => _t = t);
      if (changed) {
        ref.invalidate(walletsProvider);
        ref.invalidate(transfersProvider);
      }
    } catch (e) {
      // A failed poll is not worth showing — the previous state is still true,
      // and an error banner flashing every five seconds over good data is a
      // worse experience than a slightly stale timestamp.
      if (mounted && !quiet) setState(() => _error = apiErrorMessage(e));
    }
  }

  Future<void> _cancel() async {
    setState(() {
      _cancelling = true;
      _error = null;
    });
    try {
      final t = await ref.read(paymentsRepoProvider).cancelTransfer(widget.id);
      if (!mounted) return;
      setState(() => _t = t);
      ref.invalidate(walletsProvider);
      ref.invalidate(transfersProvider);
      ref.invalidate(activityProvider);
    } catch (e) {
      if (mounted) setState(() => _error = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _cancelling = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final tr = ref.watch(tProvider);
    final t = _t;
    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/pay')),
        title: Text(tr('mp.ts.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.7,
        child: SafeArea(
          child: t == null
              ? (_error != null
                  ? Center(child: Padding(padding: const EdgeInsets.all(24), child: ErrorBanner(_error!)))
                  : const Center(child: CircularProgressIndicator()))
              : RefreshIndicator(onRefresh: _load, child: _body(t)),
        ),
      ),
    );
  }

  Widget _body(Transfer t) {
    final tr = ref.read(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final failed = t.status == 'failed' || t.status == 'returned';
    final cancellable = t.status == 'initiated';

    return ListView(
      padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
      physics: const AlwaysScrollableScrollPhysics(),
      children: [
        FadeInColumn(children: [
          GlassCard(
            child: Column(children: [
              Money(t.amount, t.asset, size: 32),
              const SizedBox(height: 10),
              StatusPill(t.status),
              const SizedBox(height: 12),
              Avatar(t.beneficiary.title, radius: 24),
              const SizedBox(height: 8),
              // `beneficiary` is a nested object, not the flat `payeeName` the
              // web client reached for and rendered blank.
              Text(t.beneficiary.title, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700)),
              if (t.beneficiary.bank != null)
                Text(t.beneficiary.bank!, style: TextStyle(fontSize: 12, color: muted)),
              const SizedBox(height: 4),
              Directionality(
                textDirection: TextDirection.ltr,
                child: Text(t.beneficiary.formatted, style: TextStyle(fontSize: 12, color: muted)),
              ),
            ]),
          ),
          const SizedBox(height: 16),

          if (failed && t.failureReason != null)
            GlassCard(
              padding: const EdgeInsets.all(16),
              child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Icon(Icons.error_outline_rounded, color: Theme.of(context).colorScheme.error, size: 20),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Text(tr('mp.ts.failed'), style: const TextStyle(fontWeight: FontWeight.w700)),
                    const SizedBox(height: 2),
                    Text(t.failureReason!, style: TextStyle(fontSize: 12, color: muted)),
                    const SizedBox(height: 6),
                    // The one fact a worried person most wants and is least sure
                    // of. A failed transfer is refunded by the reversing entry,
                    // so saying so is true, not reassurance.
                    Text(tr('mp.ts.back'),
                        style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: muted)),
                  ]),
                ),
              ]),
            ),

          if (!failed && t.etaAt != null && !_terminal.contains(t.status)) ...[
            Row(mainAxisAlignment: MainAxisAlignment.center, children: [
              Icon(Icons.schedule_rounded, size: 16, color: muted),
              const SizedBox(width: 6),
              Text(tr('mp.ts.expected', {'when': _relative(tr, t.etaAt!)}), style: TextStyle(fontSize: 13, color: muted)),
            ]),
            const SizedBox(height: 16),
          ],

          Text(tr('mp.ts.progress'),
              style: TextStyle(fontSize: 10, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted)),
          const SizedBox(height: 12),
          PayTimeline(
            steps: [
              for (var i = 0; i < t.timeline.length; i++)
                (
                  _humanStatus(tr, t.timeline[i].status),
                  _stamp(t.timeline[i].at),
                  true,
                  i == t.timeline.length - 1,
                ),
              // The step that has not happened yet, drawn hollow. Without it the
              // timeline of an in-flight transfer ends at "sent" and looks
              // finished when it is not.
              if (!_terminal.contains(t.status))
                (
                  tr('mp.ts.arrivesAt', {'bank': t.beneficiary.bank ?? tr('mp.ts.theirBank')}),
                  t.etaAt == null ? null : _relative(tr, t.etaAt!),
                  false,
                  false,
                ),
            ],
          ),
          const SizedBox(height: 20),

          const Divider(),
          _Row(tr('mp.ts.rail'), t.rail.toUpperCase(), muted),
          _Row(tr('mp.ts.fee'), '${t.fee} ${t.asset}', muted),
          _Row(tr('mp.ts.total'), '${t.total} ${t.asset}', muted, bold: true),
          if (t.externalRef != null) _Row(tr('mp.ts.bankRef'), t.externalRef!, muted, copyable: true),
          _Row(tr('mp.ts.started'), _stamp(t.createdAt) ?? '—', muted),
          const SizedBox(height: 16),

          if (_error != null) ErrorBanner(_error!),

          // The screen list asks for "timeline, receipt". A receipt only means
          // anything once the money has actually landed, so it appears at
          // `settled` and not before — a receipt for a transfer still in flight
          // is a document asserting something that has not happened.
          if (t.status == 'settled') ...[
            OutlinedButton.icon(
              icon: const Icon(Icons.receipt_long_rounded, size: 18),
              label: Text(tr('mp.ts.receipt')),
              onPressed: () => showModalBottomSheet<void>(
                context: context,
                isScrollControlled: true,
                backgroundColor: Colors.transparent,
                builder: (_) => _ReceiptSheet(transfer: t),
              ),
            ),
            const SizedBox(height: 8),
          ],

          if (cancellable) ...[
            OutlinedButton.icon(
              icon: const Icon(Icons.block_rounded, size: 18),
              label: Text(_cancelling ? tr('mp.ts.cancelling') : tr('mp.ts.cancel')),
              style: OutlinedButton.styleFrom(foregroundColor: Theme.of(context).colorScheme.error),
              onPressed: _cancelling ? null : _cancel,
            ),
            const SizedBox(height: 6),
            Text(tr('mp.ts.cancelHint'),
                textAlign: TextAlign.center, style: TextStyle(fontSize: 11, color: muted)),
          ],
        ]),
      ],
    );
  }
}

/// The receipt, rendered in the app rather than fetched as a PDF.
///
/// ## Why not the PDF
///
/// `GET /activity/:id/receipt` exists and returns a real PDF — the same one the
/// web app serves. Mobile cannot deliver it: opening or saving a downloaded file
/// needs `url_launcher`/`share_plus`/`path_provider`, none of which are
/// dependencies, and none of which can be added without network access to pub.
///
/// Fetching bytes we cannot show would be worse than not fetching them. So the
/// receipt is rendered from data already on screen and shared as text, which is
/// what people paste into a message anyway. The PDF button belongs here the day
/// the packages land, and that is written down rather than left to be
/// rediscovered.
class _ReceiptSheet extends ConsumerWidget {
  const _ReceiptSheet({required this.transfer});
  final Transfer transfer;

  /// The receipt as plain text, in the reader's language — the labels are the
  /// same words the sheet shows, so the copy matches what was on screen.
  String _asText(Translator tr) {
    final t = transfer;
    String line(String key, String value) => '${tr(key)}: $value';
    return [
      tr('mp.ts.receiptTitle'),
      '',
      line('mp.ts.to', t.beneficiary.title),
      if (t.beneficiary.bank != null) line('mp.ts.bank', t.beneficiary.bank!),
      line('mp.ts.account', t.beneficiary.formatted),
      line('mp.ts.amount', '${t.amount} ${t.asset}'),
      line('mp.ts.fee', '${t.fee} ${t.asset}'),
      line('mp.ts.total', '${t.total} ${t.asset}'),
      line('mp.ts.rail', t.rail.toUpperCase()),
      if (t.externalRef != null) line('mp.ts.reference', t.externalRef!),
      line('mp.ts.status', _humanStatus(tr, t.status)),
      line('mp.ts.started', _stamp(t.createdAt) ?? '—'),
      '',
      tr('mp.ts.transferId', {'id': t.id}),
    ].join('\n');
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final tr = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final t = transfer;

    return Container(
      decoration: BoxDecoration(
        color: Theme.of(context).colorScheme.surface,
        borderRadius: const BorderRadius.vertical(top: Radius.circular(24)),
      ),
      padding: const EdgeInsets.fromLTRB(20, 12, 20, 28),
      child: SingleChildScrollView(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          Container(
            width: 40,
            height: 4,
            decoration: BoxDecoration(
              color: muted?.withValues(alpha: 0.3),
              borderRadius: BorderRadius.circular(999),
            ),
          ),
          const SizedBox(height: 18),
          Icon(Icons.check_circle_rounded, size: 40, color: Theme.of(context).colorScheme.primary),
          const SizedBox(height: 10),
          Text(tr('mp.ts.sent'), style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w800)),
          const SizedBox(height: 2),
          Text(_stamp(t.createdAt) ?? '', style: TextStyle(fontSize: 12, color: muted)),
          const SizedBox(height: 16),
          Money(t.amount, t.asset, size: 30),
          const SizedBox(height: 16),
          const Divider(),
          _Row(tr('mp.ts.to'), t.beneficiary.title, muted),
          if (t.beneficiary.bank != null) _Row(tr('mp.ts.bank'), t.beneficiary.bank!, muted),
          _Row(tr('mp.ts.account'), t.beneficiary.formatted, muted),
          _Row(tr('mp.ts.fee'), '${t.fee} ${t.asset}', muted),
          _Row(tr('mp.ts.total'), '${t.total} ${t.asset}', muted, bold: true),
          _Row(tr('mp.ts.rail'), t.rail.toUpperCase(), muted),
          if (t.externalRef != null) _Row(tr('mp.ts.reference'), t.externalRef!, muted, copyable: true),
          const Divider(),
          const SizedBox(height: 12),
          OutlinedButton.icon(
            icon: const Icon(Icons.copy_rounded, size: 18),
            label: Text(tr('mp.ts.copyReceipt')),
            onPressed: () async {
              await Clipboard.setData(ClipboardData(text: _asText(tr)));
              if (context.mounted) {
                ScaffoldMessenger.of(context)
                    .showSnackBar(SnackBar(content: Text(tr('mp.ts.receiptCopied'))));
              }
            },
          ),
        ]),
      ),
    );
  }
}

/// Rail statuses as sentences.
///
/// The five names are the `transfer_status` enum from migration 0003, read from
/// the schema rather than guessed. The first version of this map guessed:
/// it invented `submitted` and `awaiting_clearing`, which do not exist, and
/// omitted `processing`, which does — so a live transfer showed "We received
/// your instruction", then a bare lowercase "processing", then "Arrived". One
/// raw column value wedged between two written sentences, and only visible by
/// looking at it.
///
/// `cancelled` is deliberately absent: cancelling releases the hold and the
/// transfer never reaches the rail, so no timeline row is ever written with it.
/// The fallback below covers it and anything a future migration adds, rather
/// than asserting a name that is not in the enum.
String _humanStatus(Translator tr, String s) => switch (s) {
      'initiated' => tr('mp.ts.s.initiated'),
      'processing' => tr('mp.ts.s.processing'),
      'settled' => tr('mp.ts.s.settled'),
      'returned' => tr('mp.ts.s.returned'),
      'failed' => tr('mp.ts.s.failed'),
      _ => s.replaceAll('_', ' '),
    };

String? _stamp(String? iso) {
  if (iso == null) return null;
  final d = DateTime.tryParse(iso)?.toLocal();
  if (d == null) return null;
  final hh = d.hour.toString().padLeft(2, '0');
  final mm = d.minute.toString().padLeft(2, '0');
  return '${d.day}/${d.month} $hh:$mm';
}

String _relative(Translator tr, String iso) {
  final d = DateTime.tryParse(iso)?.toLocal();
  if (d == null) return '—';
  final diff = d.difference(DateTime.now());
  if (diff.isNegative || diff.inSeconds <= 60) return tr('mp.ts.soon');
  return etaLabel(tr, diff.inSeconds);
}

class _Row extends ConsumerWidget {
  const _Row(
    this.label,
    this.value,
    this.muted, {
    this.bold = false,
    this.copyable = false,
  });

  final String label;
  final String value;
  final Color? muted;
  final bool bold;
  final bool copyable;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final tr = ref.watch(tProvider);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 5),
      child: Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
        Text(label, style: TextStyle(fontSize: 13, color: muted)),
        Flexible(
          child: Row(mainAxisSize: MainAxisSize.min, children: [
            Flexible(
              child: Text(
                value,
                textAlign: TextAlign.end,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: 13, fontWeight: bold ? FontWeight.w800 : FontWeight.w600),
              ),
            ),
            if (copyable) ...[
              const SizedBox(width: 4),
              // A bank reference is what you read out to the bank when chasing a
              // transfer, so it needs to leave the phone without being retyped.
              InkWell(
                onTap: () async {
                  await Clipboard.setData(ClipboardData(text: value));
                  if (context.mounted) {
                    ScaffoldMessenger.of(context)
                        .showSnackBar(SnackBar(content: Text(tr('mp.ts.refCopied'))));
                  }
                },
                child: Icon(Icons.copy_rounded, size: 15, color: muted),
              ),
            ],
          ]),
        ),
      ]),
    );
  }
}
