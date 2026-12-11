import 'package:flutter/material.dart';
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

/// `/savings/:id` — add, withdraw, profit, history (mobile screen 42).
///
/// ## A locked term deposit says so instead of failing
///
/// An open term deposit rejects withdrawals server-side. Showing the button and
/// letting the 422 explain would teach the user that the app does not know its
/// own rules; the lock is stated up front, with the date, and the button is
/// simply not there. Once it matures the same screen grows a withdraw button
/// with nothing else changed — which is the point of not making maturity a
/// different screen.
class PocketDetailScreen extends ConsumerStatefulWidget {
  const PocketDetailScreen({super.key, required this.id});
  final String id;

  @override
  ConsumerState<PocketDetailScreen> createState() => _PocketDetailScreenState();
}

class _PocketDetailScreenState extends ConsumerState<PocketDetailScreen> {
  bool _busy = false;
  String? _error;

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final pocket = ref.watch(pocketProvider(widget.id));
    final movements = ref.watch(pocketMovementsProvider(widget.id));

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/savings')),
        title: Text(t('pocket.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.7,
        child: SafeArea(
          child: pocket.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(
              child: Padding(padding: const EdgeInsets.all(24), child: ErrorBanner(apiErrorMessage(e))),
            ),
            data: (p) {
              final isTerm = p.kind == 'term';
              final locked = isTerm && p.status == 'open';
              final closed = p.status == 'closed';

              return RefreshIndicator(
                onRefresh: () async {
                  ref
                    ..invalidate(pocketProvider(widget.id))
                    ..invalidate(pocketMovementsProvider(widget.id));
                },
                child: ListView(
                  padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
                  physics: const AlwaysScrollableScrollPhysics(),
                  children: [
                    FadeInColumn(children: [
                      if (_error != null) ...[ErrorBanner(_error!), const SizedBox(height: 14)],

                      GlassCard(
                        child: Column(children: [
                          GoalRing(
                            percent: p.progress?.toDouble(),
                            size: 96,
                            centreLabel: p.goal == null ? '—' : null,
                          ),
                          const SizedBox(height: 14),
                          Text(p.name,
                              style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w800)),
                          Text(isTerm ? t('savings.termPocket') : t('savings.goalPocket'),
                              style: TextStyle(fontSize: 12, color: muted)),
                          const SizedBox(height: 14),
                          Text(t('pocket.balance'),
                              style: TextStyle(
                                  fontSize: 10,
                                  letterSpacing: 1.1,
                                  fontWeight: FontWeight.w700,
                                  color: muted)),
                          const SizedBox(height: 4),
                          Directionality(
                            textDirection: TextDirection.ltr,
                            child: Text(
                              money(p.balance, asset: p.asset),
                              style: const TextStyle(
                                fontSize: 30,
                                fontWeight: FontWeight.w800,
                                fontFeatures: [FontFeature.tabularFigures()],
                              ),
                            ),
                          ),
                          if (p.goal != null)
                            Text(t('pocket.goal', {'goal': money(p.goal!, asset: p.asset)}),
                                style: TextStyle(fontSize: 13, color: muted)),
                          if (p.targetDate != null)
                            Text(t('pocket.targetDate', {'date': shortDate(p.targetDate!)}),
                                style: TextStyle(fontSize: 12, color: muted)),
                        ]),
                      ),

                      const SizedBox(height: 16),

                      if (p.term != null) _TermCard(pocket: p, t: t),

                      if (!closed) ...[
                        const SizedBox(height: 16),
                        Row(children: [
                          Expanded(
                            child: GradientButton(
                              label: t('pocket.add'),
                              icon: Icons.add_rounded,
                              height: 48,
                              onPressed: _busy ? null : () => _amountSheet(t, p, deposit: true),
                            ),
                          ),
                          const SizedBox(width: 12),
                          // Absent entirely while a term is locked — see the
                          // class doc. A disabled button that never explains
                          // itself is the same dead end with extra steps.
                          if (!locked)
                            Expanded(
                              child: OutlinedButton(
                                onPressed:
                                    _busy ? null : () => _amountSheet(t, p, deposit: false),
                                style: OutlinedButton.styleFrom(
                                    minimumSize: const Size.fromHeight(48)),
                                child: Text(t('pocket.withdraw')),
                              ),
                            ),
                        ]),
                      ],

                      const SizedBox(height: 22),
                      Text(t('pocket.history').toUpperCase(),
                          style: TextStyle(
                              fontSize: 10,
                              letterSpacing: 1.1,
                              fontWeight: FontWeight.w700,
                              color: muted)),
                      const SizedBox(height: 8),
                      movements.when(
                        loading: () => const SizedBox(
                          height: 40,
                          child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
                        ),
                        error: (e, _) => LoadFailed(
                          message: apiErrorMessage(e),
                          onRetry: () => ref.invalidate(pocketMovementsProvider(widget.id)),
                        ),
                        data: (rows) => rows.isEmpty
                            ? EmptyState(
                                icon: Icons.history_rounded,
                                title: t('pocket.noHistory'),
                                body: t('pocket.noHistoryBody'),
                              )
                            : Column(
                                children: [
                                  for (final m in rows)
                                    _MovementRow(movement: m, asset: p.asset, t: t),
                                ],
                              ),
                      ),

                      if (!closed) ...[
                        const SizedBox(height: 22),
                        TextButton(
                          onPressed: _busy ? null : () => _confirmClose(t, p),
                          style: TextButton.styleFrom(
                              foregroundColor: Theme.of(context).colorScheme.error),
                          child: Text(t('pocket.close')),
                        ),
                      ],
                    ]),
                  ],
                ),
              );
            },
          ),
        ),
      ),
    );
  }

  /// Add or withdraw, in a sheet rather than on a route.
  ///
  /// The amount is the *only* input, and the pocket's balance is the context for
  /// deciding it — so keeping the balance on screen behind the sheet is worth
  /// more than a full page would be.
  Future<void> _amountSheet(Translator t, Pocket p, {required bool deposit}) async {
    final controller = TextEditingController();
    String? sheetError;

    final amount = await showModalBottomSheet<String>(
      context: context,
      isScrollControlled: true,
      builder: (c) => StatefulBuilder(
        builder: (c, setSheet) => Padding(
          padding: EdgeInsets.fromLTRB(20, 20, 20, MediaQuery.of(c).viewInsets.bottom + 20),
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            Text(
              deposit
                  ? t('pocket.addTitle', {'name': p.name})
                  : t('pocket.withdrawTitle', {'name': p.name}),
              style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w800),
            ),
            const SizedBox(height: 16),
            if (sheetError != null) ...[ErrorBanner(sheetError!), const SizedBox(height: 12)],
            GlassField(
              controller: controller,
              label: '${t('pocket.amountLabel')} (${p.asset})',
              icon: Icons.payments_rounded,
              keyboardType: const TextInputType.numberWithOptions(decimal: true),
              ltr: true,
            ),
            const SizedBox(height: 16),
            GradientButton(
              label: deposit ? t('pocket.add') : t('pocket.withdraw'),
              onPressed: () {
                final value = controller.text.trim();
                if (value.isEmpty || (double.tryParse(value) ?? 0) <= 0) {
                  setSheet(() => sheetError = t('error.amountInvalid'));
                  return;
                }
                Navigator.pop(c, value);
              },
            ),
            const SizedBox(height: 8),
            TextButton(onPressed: () => Navigator.pop(c), child: Text(t('action.cancel'))),
          ]),
        ),
      ),
    );

    controller.dispose();
    if (amount == null || !mounted) return;

    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final repo = ref.read(m04RepoProvider);
      // A fresh key per confirmed sheet: two separate 500-deposits are two
      // deposits, and sharing a key would silently make the second a no-op.
      final key = newIdempotencyKey(deposit ? 'pocket-in' : 'pocket-out');
      if (deposit) {
        await repo.deposit(p.id, amount, idempotencyKey: key);
      } else {
        await repo.withdraw(p.id, amount, idempotencyKey: key);
      }
      if (!mounted) return;
      ref
        ..invalidate(pocketProvider(widget.id))
        ..invalidate(pocketMovementsProvider(widget.id))
        ..invalidate(pocketsProvider);
      setState(() => _busy = false);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = apiErrorMessage(e);
        _busy = false;
      });
    }
  }

  Future<void> _confirmClose(Translator t, Pocket p) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text(t('pocket.closeConfirm')),
        content: Text(t('pocket.closeBody', {'balance': money(p.balance, asset: p.asset)})),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: Text(t('action.cancel'))),
          TextButton(
            onPressed: () => Navigator.pop(c, true),
            style: TextButton.styleFrom(foregroundColor: Theme.of(c).colorScheme.error),
            child: Text(t('pocket.close')),
          ),
        ],
      ),
    );
    if (ok != true || !mounted) return;

    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await ref
          .read(m04RepoProvider)
          .closePocket(p.id, idempotencyKey: newIdempotencyKey('pocket-close'));
      if (!mounted) return;
      ref.invalidate(pocketsProvider);
      context.go('/savings');
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = apiErrorMessage(e);
        _busy = false;
      });
    }
  }
}

class _TermCard extends StatelessWidget {
  const _TermCard({required this.pocket, required this.t});
  final Pocket pocket;
  final Translator t;

  @override
  Widget build(BuildContext context) {
    final term = pocket.term!;
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final matured = pocket.status == 'matured';
    final tone = matured ? Colors.green.shade600 : Theme.of(context).colorScheme.primary;

    return GlassCard(
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          Icon(matured ? Icons.verified_rounded : Icons.lock_clock_rounded, size: 18, color: tone),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              matured ? t('savings.matured') : t('pocket.locked', {'date': shortDate(term.maturesAt)}),
              style: TextStyle(fontWeight: FontWeight.w700, color: tone),
            ),
          ),
          // Basis points to a percentage without a float: 875 bps → "8.75".
          Text(t('pocket.rate', {'rate': _bpsToPercent(term.rateBps)}),
              style: TextStyle(fontSize: 12, color: muted)),
        ]),
        const SizedBox(height: 10),
        Text(
          matured
              ? t('pocket.maturedBody', {'profit': money(term.accrued, asset: pocket.asset)})
              : t('pocket.lockedBody', {'date': shortDate(term.maturesAt)}),
          style: TextStyle(fontSize: 12, color: muted),
        ),
        const SizedBox(height: 12),
        Row(children: [
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(t('pocket.profitEarned'), style: TextStyle(fontSize: 11, color: muted)),
              const SizedBox(height: 2),
              Directionality(
                textDirection: TextDirection.ltr,
                child: Text(
                  money(term.accrued, asset: pocket.asset),
                  style: TextStyle(
                    fontSize: 18,
                    fontWeight: FontWeight.w800,
                    color: Colors.green.shade700,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
              ),
              Text(t('pocket.profitProjected', {'projected': money(term.projected)}),
                  style: TextStyle(fontSize: 11, color: muted)),
            ]),
          ),
          GoalRing(
            percent: _accruedPercent(term),
            size: 56,
            semanticLabel: t('pocket.profitEarned'),
          ),
        ]),
      ]),
    );
  }
}

/// Basis points as a percentage string, by string surgery.
///
/// 875 → "8.75", 1000 → "10", 50 → "0.5". Division by 100.0 would be simpler and
/// would print "8.750000000000001" often enough to matter on a screen about
/// money.
String _bpsToPercent(int bps) {
  final negative = bps < 0;
  final digits = bps.abs().toString().padLeft(3, '0');
  final whole = digits.substring(0, digits.length - 2);
  final frac = digits.substring(digits.length - 2).replaceFirst(RegExp(r'0+$'), '');
  return '${negative ? '−' : ''}$whole${frac.isEmpty ? '' : '.$frac'}';
}

/// Profit accrued as a share of profit projected, 0–100.
double? _accruedPercent(Term term) {
  final accrued = double.tryParse(term.accrued);
  final projected = double.tryParse(term.projected);
  if (accrued == null || projected == null || projected <= 0) return null;
  // A ratio for a ring's *angle* only — never a displayed amount, so the float
  // here cannot round anybody's money. The figures beside it are strings.
  return (accrued / projected * 100).clamp(0, 100).toDouble();
}

class _MovementRow extends StatelessWidget {
  const _MovementRow({required this.movement, required this.asset, required this.t});
  final Map<String, dynamic> movement;
  final String asset;
  final Translator t;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.65);
    final source = movement['source']?.toString() ?? '';
    // The amount carries its own sign from the database, which is why a
    // withdrawal cannot render as a deposit here.
    final amount = movement['amount']?.toString() ?? '0';
    final negative = amount.startsWith('-');
    final at = movement['at']?.toString();

    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 8),
      child: Row(children: [
        CircleAvatar(
          radius: 16,
          backgroundColor: (negative ? Colors.orange : Colors.green).withValues(alpha: 0.14),
          child: Icon(
            _movementIcon(source),
            size: 16,
            color: negative ? Colors.orange.shade800 : Colors.green.shade700,
          ),
        ),
        const SizedBox(width: 12),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(movementLabel(t, source),
                style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 13)),
            if (at != null)
              Text(shortDate(at), style: TextStyle(fontSize: 11, color: muted)),
          ]),
        ),
        Directionality(
          textDirection: TextDirection.ltr,
          child: Text(
            money(amount, asset: asset),
            style: TextStyle(
              fontWeight: FontWeight.w700,
              fontSize: 14,
              color: negative ? null : Colors.green.shade700,
              fontFeatures: const [FontFeature.tabularFigures()],
            ),
          ),
        ),
      ]),
    );
  }
}

/// A `savings_movement_source` value as a label, falling back to the slug.
String movementLabel(Translator t, String source) {
  final key = 'movement.$source';
  final label = t(key);
  return label == key ? source : label;
}

IconData _movementIcon(String source) => switch (source) {
      'round_up' => Icons.auto_awesome_rounded,
      'auto_save' => Icons.repeat_rounded,
      'profit' => Icons.trending_up_rounded,
      'withdrawal' => Icons.arrow_upward_rounded,
      'maturity' => Icons.verified_rounded,
      _ => Icons.arrow_downward_rounded,
    };
