import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/m04_repo.dart';
import '../../core/payments_repo.dart' show newIdempotencyKey;
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';

/// `/savings/new` — goal pocket or term deposit, with a projection (screen 43).
///
/// ## The projection comes from the server every time
///
/// `POST /savings/projection` runs the same arithmetic the accrual job runs —
/// `dailyProfit × days`, not the closed form — so the figure on this screen is
/// the figure that gets paid, to the minor unit. Recomputing it here with
/// `principal * rate * days / 365` would produce a number that is *nearly*
/// right, and a savings product that quotes 812.49 and pays 812.50 is a support
/// ticket every single time.
///
/// ## The lock warning is not a footnote
///
/// A term deposit is the only place in this app where a user's own money becomes
/// unavailable to them by choice. That fact gets a bordered block above the
/// button, not grey small print below it.
class CreatePocketScreen extends ConsumerStatefulWidget {
  const CreatePocketScreen({super.key});

  @override
  ConsumerState<CreatePocketScreen> createState() => _CreatePocketScreenState();
}

class _CreatePocketScreenState extends ConsumerState<CreatePocketScreen> {
  final _name = TextEditingController();
  final _goal = TextEditingController();
  final _opening = TextEditingController();
  final _principal = TextEditingController();

  bool _term = false;
  int _termDays = 90;
  DateTime? _targetDate;

  Timer? _debounce;
  bool _projecting = false;
  ({String projectedProfit, int rateBps, String principal})? _projection;

  bool _busy = false;
  String? _error;

  static const _asset = 'PKR';
  static const _termOptions = [30, 90, 180, 365];

  @override
  void dispose() {
    _debounce?.cancel();
    _name.dispose();
    _goal.dispose();
    _opening.dispose();
    _principal.dispose();
    super.dispose();
  }

  /// Debounced so typing "10000" is one request, not five.
  void _scheduleProjection() {
    _debounce?.cancel();
    setState(() => _projection = null);
    final principal = _principal.text.trim();
    if (principal.isEmpty || (double.tryParse(principal) ?? 0) <= 0) return;
    _debounce = Timer(const Duration(milliseconds: 450), _project);
  }

  Future<void> _project() async {
    final principal = _principal.text.trim();
    setState(() => _projecting = true);
    try {
      final r = await ref
          .read(m04RepoProvider)
          .projection(principal: principal, termDays: _termDays, asset: _asset);
      if (!mounted) return;
      setState(() {
        _projection = r;
        _projecting = false;
      });
    } catch (_) {
      // A failed projection must not block the form: the server prices the
      // deposit at creation regardless, and a red banner over an estimate reads
      // as though the deposit itself failed.
      if (mounted) setState(() => _projecting = false);
    }
  }

  Future<void> _create(Translator t) async {
    if (_name.text.trim().isEmpty) {
      setState(() => _error = t('error.nameRequired'));
      return;
    }
    if (_term) {
      final principal = _principal.text.trim();
      if (principal.isEmpty || (double.tryParse(principal) ?? 0) <= 0) {
        setState(() => _error = t('error.amountRequired'));
        return;
      }
    }

    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final repo = ref.read(m04RepoProvider);
      final created = _term
          ? await repo.openTerm(
              name: _name.text.trim(),
              asset: _asset,
              principal: _principal.text.trim(),
              termDays: _termDays,
              idempotencyKey: newIdempotencyKey('term'),
            )
          : await repo.createPocket(
              name: _name.text.trim(),
              asset: _asset,
              goal: _goal.text.trim().isEmpty ? null : _goal.text.trim(),
              targetDate: _targetDate?.toIso8601String().substring(0, 10),
              openingDeposit: _opening.text.trim().isEmpty ? null : _opening.text.trim(),
              idempotencyKey: newIdempotencyKey('pocket'),
            );
      if (!mounted) return;
      ref.invalidate(pocketsProvider);
      context.go('/savings/${created.id}');
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = apiErrorMessage(e);
        _busy = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/savings')),
        title: Text(t('create.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.7,
        child: SafeArea(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
            children: [
              FadeInColumn(children: [
                if (_error != null) ...[ErrorBanner(_error!), const SizedBox(height: 14)],

                SegmentedButton<bool>(
                  segments: [
                    ButtonSegment(
                      value: false,
                      icon: const Icon(Icons.flag_rounded, size: 16),
                      label: Text(t('create.goalTab')),
                    ),
                    ButtonSegment(
                      value: true,
                      icon: const Icon(Icons.lock_clock_rounded, size: 16),
                      label: Text(t('create.termTab')),
                    ),
                  ],
                  selected: {_term},
                  onSelectionChanged: (s) => setState(() {
                    _term = s.first;
                    _error = null;
                  }),
                ),
                const SizedBox(height: 18),

                GlassCard(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    GlassField(
                      controller: _name,
                      label: t('create.nameLabel'),
                      icon: Icons.savings_rounded,
                      onChanged: (_) => setState(() => _error = null),
                    ),
                    const SizedBox(height: 6),
                    Text(t('create.nameHint'), style: TextStyle(fontSize: 11, color: muted)),

                    if (!_term) ...[
                      const SizedBox(height: 16),
                      GlassField(
                        controller: _goal,
                        label: '${t('create.goalLabel')} ($_asset)',
                        icon: Icons.flag_rounded,
                        keyboardType: const TextInputType.numberWithOptions(decimal: true),
                        ltr: true,
                      ),
                      const SizedBox(height: 16),
                      InkWell(
                        onTap: _pickDate,
                        child: InputDecorator(
                          decoration: InputDecoration(
                            labelText: t('create.targetDateLabel'),
                            border: const OutlineInputBorder(),
                            prefixIcon: const Icon(Icons.event_rounded, size: 20),
                          ),
                          child: Text(
                            _targetDate == null
                                ? '—'
                                : shortDate(_targetDate!.toIso8601String()),
                          ),
                        ),
                      ),
                      const SizedBox(height: 16),
                      GlassField(
                        controller: _opening,
                        label: '${t('create.openingLabel')} ($_asset)',
                        icon: Icons.payments_rounded,
                        keyboardType: const TextInputType.numberWithOptions(decimal: true),
                        ltr: true,
                      ),
                      const SizedBox(height: 10),
                      Text(t('create.goalHelp'), style: TextStyle(fontSize: 12, color: muted)),
                    ] else ...[
                      const SizedBox(height: 16),
                      GlassField(
                        controller: _principal,
                        label: '${t('create.principalLabel')} ($_asset)',
                        icon: Icons.lock_rounded,
                        keyboardType: const TextInputType.numberWithOptions(decimal: true),
                        ltr: true,
                        onChanged: (_) {
                          setState(() => _error = null);
                          _scheduleProjection();
                        },
                      ),
                      const SizedBox(height: 16),
                      Text(t('create.termLabel'),
                          style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600)),
                      const SizedBox(height: 8),
                      Wrap(
                        spacing: 8,
                        children: [
                          for (final days in _termOptions)
                            ChoiceChip(
                              label: Text(days % 30 == 0 && days >= 60
                                  ? t('create.termMonths', {'months': days ~/ 30})
                                  : t('create.termDays', {'days': days})),
                              selected: _termDays == days,
                              onSelected: (_) {
                                setState(() => _termDays = days);
                                _scheduleProjection();
                              },
                            ),
                        ],
                      ),
                    ],
                  ]),
                ),

                if (_term) ...[
                  const SizedBox(height: 16),
                  _ProjectionCard(
                    projecting: _projecting,
                    projection: _projection,
                    termDays: _termDays,
                    asset: _asset,
                    t: t,
                  ),
                  const SizedBox(height: 14),
                  Container(
                    padding: const EdgeInsets.all(14),
                    decoration: BoxDecoration(
                      color: Colors.orange.withValues(alpha: 0.10),
                      borderRadius: BorderRadius.circular(14),
                      border: Border.all(color: Colors.orange.withValues(alpha: 0.35)),
                    ),
                    child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      Icon(Icons.warning_amber_rounded, size: 18, color: Colors.orange.shade800),
                      const SizedBox(width: 10),
                      Expanded(
                        child: Text(
                          t('create.lockWarning', {
                            'principal': _principal.text.trim().isEmpty
                                ? t('create.principalLabel').toLowerCase()
                                : money(_principal.text.trim(), asset: _asset),
                          }),
                          style: const TextStyle(fontSize: 12),
                        ),
                      ),
                    ]),
                  ),
                ],

                const SizedBox(height: 20),
                GradientButton(
                  label: _busy
                      ? t('create.creating')
                      : (_term ? t('create.createTerm') : t('create.createGoal')),
                  icon: _term ? Icons.lock_rounded : Icons.add_rounded,
                  loading: _busy,
                  onPressed: _busy ? null : () => _create(t),
                ),
              ]),
            ],
          ),
        ),
      ),
    );
  }

  Future<void> _pickDate() async {
    final now = DateTime.now();
    final picked = await showDatePicker(
      context: context,
      initialDate: _targetDate ?? now.add(const Duration(days: 90)),
      // A savings goal in the past is not a goal. The picker enforces it so the
      // server does not have to explain it.
      firstDate: now.add(const Duration(days: 1)),
      lastDate: DateTime(now.year + 10),
    );
    if (picked != null) setState(() => _targetDate = picked);
  }
}

class _ProjectionCard extends StatelessWidget {
  const _ProjectionCard({
    required this.projecting,
    required this.projection,
    required this.termDays,
    required this.asset,
    required this.t,
  });
  final bool projecting;
  final ({String projectedProfit, int rateBps, String principal})? projection;
  final int termDays;
  final String asset;
  final Translator t;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final green = Colors.green.shade700;

    if (projecting) {
      return const GlassCard(
        child: Center(
          child: Padding(
            padding: EdgeInsets.all(8),
            child: SizedBox(width: 22, height: 22, child: CircularProgressIndicator(strokeWidth: 2)),
          ),
        ),
      );
    }
    if (projection == null) {
      return GlassCard(
        child: Text(t('create.projectionPending'),
            textAlign: TextAlign.center, style: TextStyle(fontSize: 13, color: muted)),
      );
    }

    final p = projection!;
    final matures = DateTime.now().add(Duration(days: termDays));

    return GlassCard(
      child: Column(children: [
        Text(t('create.projection'),
            style: TextStyle(
                fontSize: 10, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted)),
        const SizedBox(height: 8),
        Directionality(
          textDirection: TextDirection.ltr,
          child: Text(
            money(p.projectedProfit, asset: asset),
            style: TextStyle(
              fontSize: 28,
              fontWeight: FontWeight.w800,
              color: green,
              fontFeatures: const [FontFeature.tabularFigures()],
            ),
          ),
        ),
        const SizedBox(height: 6),
        Text(
          t('create.projectionBody', {
            'profit': money(p.projectedProfit, asset: asset),
            'rate': _percent(p.rateBps),
            'date': shortDate(matures.toIso8601String()),
          }),
          textAlign: TextAlign.center,
          style: TextStyle(fontSize: 12, color: muted),
        ),
      ]),
    );
  }
}

/// Basis points as a percentage, without dividing by 100.0.
String _percent(int bps) {
  final digits = bps.abs().toString().padLeft(3, '0');
  final whole = digits.substring(0, digits.length - 2);
  final frac = digits.substring(digits.length - 2).replaceFirst(RegExp(r'0+$'), '');
  return '$whole${frac.isEmpty ? '' : '.$frac'}';
}
