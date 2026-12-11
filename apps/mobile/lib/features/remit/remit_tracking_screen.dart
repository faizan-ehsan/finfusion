import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/m04_repo.dart';
import '../../core/payments_models.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';
import '../pay/pay_widgets.dart';
import 'remit_screen.dart' show deliveryIcon, deliveryLabel;

/// `/remit/:id` — status timeline (mobile screen 33).
///
/// ## The stage list comes from the server, not from a constant here
///
/// `Remittance.stages` is every stage *this corridor* passes through, and
/// `timeline` is the ones that have happened. Rendering the future from the
/// server's own list means a corridor with a compliance hold shows that step
/// greyed ahead of time instead of surprising the user with it — and it means
/// adding a stage to a corridor does not need a mobile release.
///
/// ## Polling stops when the transfer does
///
/// `delivered`, `refunded` and `failed` are terminal. Polling a finished record
/// forever is the commonest way a tracking screen becomes an app's largest
/// source of idle requests, and it is invisible in testing because the screen
/// looks right the whole time.
class RemitTrackingScreen extends ConsumerStatefulWidget {
  const RemitTrackingScreen({super.key, required this.id});
  final String id;

  @override
  ConsumerState<RemitTrackingScreen> createState() => _RemitTrackingScreenState();
}

const _terminal = {'delivered', 'refunded', 'failed'};

class _RemitTrackingScreenState extends ConsumerState<RemitTrackingScreen> {
  Timer? _poll;

  @override
  void initState() {
    super.initState();
    _poll = Timer.periodic(const Duration(seconds: 8), (_) {
      final current = ref.read(remittanceProvider(widget.id)).valueOrNull;
      if (current != null && _terminal.contains(current.status)) {
        _poll?.cancel();
        return;
      }
      ref.invalidate(remittanceProvider(widget.id));
    });
  }

  @override
  void dispose() {
    _poll?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final remittance = ref.watch(remittanceProvider(widget.id));

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/remit')),
        title: Text(t('track.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.7,
        child: SafeArea(
          child: remittance.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(
              child: Padding(
                padding: const EdgeInsets.all(24),
                child: Column(mainAxisSize: MainAxisSize.min, children: [
                  ErrorBanner(apiErrorMessage(e)),
                  const SizedBox(height: 12),
                  OutlinedButton(
                    onPressed: () => context.go('/remit'),
                    child: Text(t('action.back')),
                  ),
                ]),
              ),
            ),
            data: (r) => RefreshIndicator(
              onRefresh: () async => ref.invalidate(remittanceProvider(widget.id)),
              child: ListView(
                padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
                physics: const AlwaysScrollableScrollPhysics(),
                children: [
                  FadeInColumn(children: [
                    GlassCard(
                      child: Column(children: [
                        StatusPill(r.status),
                        const SizedBox(height: 14),
                        Money(r.receiveAmount, r.receiveAsset, size: 30),
                        const SizedBox(height: 4),
                        Text(
                          '${money(r.sendAmount, asset: r.sendAsset)} · ${t('remit.rate')} ${r.rate}',
                          style: TextStyle(fontSize: 12, color: muted),
                        ),
                        const SizedBox(height: 12),
                        Row(mainAxisAlignment: MainAxisAlignment.center, children: [
                          Avatar(r.recipientName),
                          const SizedBox(width: 10),
                          Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                            Text(r.recipientName,
                                style: const TextStyle(fontWeight: FontWeight.w700)),
                            Row(children: [
                              Icon(deliveryIcon(r.delivery), size: 12, color: muted),
                              const SizedBox(width: 4),
                              // Masked by the server on read — the full
                              // destination is never returned once the transfer
                              // exists, so there is nothing here to leak.
                              Text(
                                '${deliveryLabel(t, r.delivery)} · ${r.recipientDetail}',
                                style: TextStyle(fontSize: 11, color: muted),
                              ),
                            ]),
                          ]),
                        ]),
                      ]),
                    ),

                    const SizedBox(height: 16),

                    if (r.status == 'compliance_hold' || r.complianceReason != null)
                      _Notice(
                        icon: Icons.gpp_maybe_rounded,
                        tone: Colors.orange.shade700,
                        title: t('track.onHold'),
                        body: t('track.onHoldBody', {'reason': r.complianceReason ?? '—'}),
                      ),
                    if (r.status == 'failed')
                      _Notice(
                        icon: Icons.error_outline_rounded,
                        tone: Theme.of(context).colorScheme.error,
                        title: t('track.failed'),
                        body: t('track.failedBody', {'reason': r.failureReason ?? ''}),
                      ),
                    if (r.status == 'refunded')
                      _Notice(
                        icon: Icons.undo_rounded,
                        tone: Theme.of(context).colorScheme.primary,
                        title: t('track.refunded'),
                        body: t('track.refundedBody'),
                      ),

                    const SizedBox(height: 6),
                    Text(
                      t('track.stagesRemaining', {
                        'done': r.timeline.length,
                        'total': r.stages.length,
                      }).toUpperCase(),
                      style: TextStyle(
                          fontSize: 10,
                          letterSpacing: 1.1,
                          fontWeight: FontWeight.w700,
                          color: muted),
                    ),
                    const SizedBox(height: 12),
                    PayTimeline(steps: _steps(r)),

                    const SizedBox(height: 20),
                    if (r.partnerRef != null)
                      _CopyRow(label: t('track.reference'), value: r.partnerRef!),
                    _KeyValue(label: t('track.sent', {'when': ''}).trim(), value: shortDate(r.createdAt)),
                    if (r.deliveredAt != null)
                      _KeyValue(
                        label: t('track.delivered', {'when': ''}).trim(),
                        value: shortDate(r.deliveredAt!),
                      ),
                    _KeyValue(label: t('remit.fee'), value: money(r.fee, asset: r.sendAsset)),
                  ]),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }

  /// `(label, when, done, current)` for `PayTimeline`.
  ///
  /// Built by walking `stages` — the corridor's full path — and looking each one
  /// up in the timeline. Walking the timeline instead would draw only what has
  /// happened, turning a five-step transfer at step one into a one-step transfer
  /// that looks finished.
  ///
  /// ## The join is on `stage`, not on `status`
  ///
  /// A timeline row carries both. `status` is the `remittance_status` enum
  /// (`funded`, `processing`, `delivered`); `stage` is the corridor's own wording
  /// — "Sent to partner", "With the receiving bank" — and `stages[]` is a list of
  /// exactly those strings. Joining on `status` compares `'funded'` to
  /// `'Funded'`, matches nothing, and renders every step as not-yet-reached on
  /// the one screen whose entire job is saying which step you are on.
  ///
  /// This nearly shipped: `stage` was missing from the generated model because
  /// two different inline types were both named `Timeline` and the generator
  /// silently reused the first. `gen-dart-models.mjs` now refuses that.
  List<(String, String?, bool, bool)> _steps(Remittance r) {
    final done = <String, String>{
      for (final entry in r.timeline)
        if (entry.stage != null) entry.stage!: entry.at,
    };
    var currentSeen = false;

    return [
      for (final stage in r.stages)
        () {
          final at = done[stage];
          final isDone = at != null;
          // The first not-yet-reached stage is the one in progress — unless the
          // transfer is finished, in which case nothing is in progress and a
          // pulsing "current" marker on a delivered transfer would be a lie.
          final isCurrent = !isDone && !currentSeen && !_terminal.contains(r.status);
          if (!isDone && !currentSeen) currentSeen = true;
          return (stage, at == null ? null : shortDate(at), isDone, isCurrent);
        }(),
    ];
  }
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

class _KeyValue extends StatelessWidget {
  const _KeyValue({required this.label, required this.value});
  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 5),
      child: Row(children: [
        Expanded(child: Text(label, style: TextStyle(fontSize: 13, color: muted))),
        const SizedBox(width: 12),
        Directionality(
          textDirection: TextDirection.ltr,
          child: Text(
            value,
            textAlign: TextAlign.end,
            style: const TextStyle(
              fontSize: 13,
              fontWeight: FontWeight.w600,
              fontFeatures: [FontFeature.tabularFigures()],
            ),
          ),
        ),
      ]),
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
          Expanded(child: _KeyValue(label: label, value: value)),
          const Icon(Icons.copy_rounded, size: 14),
        ]),
      );
}
