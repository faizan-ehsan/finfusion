import 'dart:async';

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
import '../pay/pay_widgets.dart';

/// `/topup` — mobile top-up (mobile screen 31).
///
/// ## Detection is a suggestion, never a gate
///
/// `GET /topups/detect` does longest-prefix matching and returns `confident`.
/// When it is confident the network is filled in and the user carries on;
/// when it is not, the picker opens with nothing chosen and the copy says why.
/// What it never does is *block* — a number with an unknown prefix is a number
/// that still needs topping up, and a directory that refuses unfamiliar prefixes
/// is a directory that ages badly.
///
/// ## The bundle is the amount
///
/// Airtime and bundles are one field wearing two shapes: pick a bundle and the
/// amount becomes its price and stops being editable. Keeping both live lets
/// someone select a 500 bundle, type 300, and send something the operator has no
/// name for.
class TopupScreen extends ConsumerStatefulWidget {
  const TopupScreen({super.key});

  @override
  ConsumerState<TopupScreen> createState() => _TopupScreenState();
}

class _TopupScreenState extends ConsumerState<TopupScreen> {
  final _msisdn = TextEditingController();
  final _amount = TextEditingController();

  Timer? _debounce;
  bool _detecting = false;
  bool _detected = false;
  bool _international = false;
  String? _country;
  String? _operatorId;
  String? _bundleId;
  bool _bundleTab = false;

  bool _busy = false;
  String? _error;
  String? _idemKey;
  Topup? _sent;

  @override
  void dispose() {
    _debounce?.cancel();
    _msisdn.dispose();
    _amount.dispose();
    super.dispose();
  }

  /// Debounced, because this fires per keystroke on a field people type fast.
  ///
  /// 400 ms is chosen against the shape of the input rather than by feel: an
  /// eleven-digit number typed at a normal pace lands inside the window, so a
  /// full number produces one request, not eleven.
  void _onNumberChanged(String value) {
    setState(() {
      _error = null;
      _detected = false;
      // A different number is a different attempt. Carrying the key over would
      // let a mistyped-then-corrected number replay the *first* top-up.
      _idemKey = null;
      _sent = null;
    });
    _debounce?.cancel();
    final digits = value.replaceAll(RegExp(r'\D'), '');
    if (digits.length < 6) return;
    _debounce = Timer(const Duration(milliseconds: 400), () => _detect(digits));
  }

  Future<void> _detect(String msisdn) async {
    setState(() => _detecting = true);
    try {
      final r = await ref.read(m04RepoProvider).detect(msisdn);
      if (!mounted) return;
      setState(() {
        _detecting = false;
        _detected = r.confident;
        _international = r.international;
        _country = r.operator?.country;
        if (r.confident && r.operator != null) {
          _operatorId = r.operator!.id;
          // The bundle list belongs to the old network; keeping it would offer
          // a Jazz bundle on a Telenor number.
          _bundleId = null;
        }
      });
    } catch (_) {
      // Detection failing is not the user's problem — the picker still works,
      // and a red banner over an optional convenience is noise.
      if (mounted) setState(() => _detecting = false);
    }
  }

  Operator? _operator(List<Operator> all) {
    for (final o in all) {
      if (o.id == _operatorId) return o;
    }
    return null;
  }

  Bundle? _bundle(List<Bundle> all) {
    for (final b in all) {
      if (b.id == _bundleId) return b;
    }
    return null;
  }

  Future<void> _send(Translator t, Operator op, Bundle? bundle) async {
    final msisdn = _msisdn.text.replaceAll(RegExp(r'\s'), '');
    if (msisdn.isEmpty) {
      setState(() => _error = t('error.numberRequired'));
      return;
    }

    final amount = bundle?.price ?? _amount.text.trim();
    if (bundle == null) {
      if (amount.isEmpty) {
        setState(() => _error = t('error.amountRequired'));
        return;
      }
      final value = double.tryParse(amount);
      if (value == null || value <= 0) {
        setState(() => _error = t('error.amountInvalid'));
        return;
      }
      // Compared as decimals for a *range check only* — nothing here is stored
      // or sent as a double, and the server enforces the same bounds. Rejecting
      // an in-range amount because of a float epsilon would be worse than the
      // round trip, so the comparison stays inclusive.
      final min = double.tryParse(op.minAmount);
      final max = double.tryParse(op.maxAmount);
      if (min != null && max != null && (value < min || value > max)) {
        setState(() => _error = t('topup.outOfRange', {
              'operator': op.name,
              'min': money(op.minAmount),
              'max': money(op.maxAmount),
            }));
        return;
      }
    }

    setState(() {
      _busy = true;
      _error = null;
      _idemKey ??= newIdempotencyKey('topup');
    });

    try {
      final sent = await ref.read(m04RepoProvider).topup(
            msisdn: msisdn,
            asset: 'PKR',
            amount: bundle == null ? amount : null,
            bundleId: bundle?.id,
            operatorId: op.id,
            idempotencyKey: _idemKey!,
          );
      if (!mounted) return;
      ref.invalidate(topupHistoryProvider);
      setState(() {
        _sent = sent;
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

  void _reset() => setState(() {
        _sent = null;
        _idemKey = null;
        _amount.clear();
        _bundleId = null;
        _error = null;
      });

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final operators = ref.watch(operatorsProvider);

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/pay')),
        title: Text(t('topup.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.7,
        child: SafeArea(
          child: operators.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(
              child: Padding(padding: const EdgeInsets.all(24), child: ErrorBanner(apiErrorMessage(e))),
            ),
            data: (all) => _sent != null
                ? _receipt(t, _sent!)
                : _form(t, all),
          ),
        ),
      ),
    );
  }

  Widget _form(Translator t, List<Operator> operators) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final op = _operator(operators);
    final bundles = _operatorId == null
        ? const AsyncValue<List<Bundle>>.data([])
        : ref.watch(bundlesProvider(_operatorId));
    final bundleRows = bundles.valueOrNull ?? const <Bundle>[];
    final bundle = _bundleTab ? _bundle(bundleRows) : null;
    final history = ref.watch(topupHistoryProvider);

    return ListView(
      padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
      children: [
        FadeInColumn(children: [
          if (_error != null) ...[ErrorBanner(_error!), const SizedBox(height: 14)],

          GlassCard(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              GlassField(
                controller: _msisdn,
                label: t('topup.numberLabel'),
                icon: Icons.smartphone_rounded,
                keyboardType: TextInputType.phone,
                // A phone number is an identifier, and a mirrored one dials
                // someone else.
                ltr: true,
                onChanged: _onNumberChanged,
                suffix: _detecting
                    ? const Padding(
                        padding: EdgeInsets.all(12),
                        child: SizedBox(
                          width: 16,
                          height: 16,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        ),
                      )
                    : _detected
                        ? Icon(Icons.check_circle_rounded, color: Colors.green.shade600, size: 20)
                        : null,
              ),
              const SizedBox(height: 6),
              Text(t('topup.numberHint'), style: TextStyle(fontSize: 11, color: muted)),
              const SizedBox(height: 14),

              DropdownButtonFormField<String>(
                initialValue: _operatorId,
                isExpanded: true,
                decoration: InputDecoration(
                  labelText: t('topup.notDetected'),
                  border: const OutlineInputBorder(),
                  // The tick belongs on the *number* field, which is what was
                  // recognised. Here it just confirms the selection came from
                  // detection rather than from the user.
                  suffixIcon: _detected
                      ? Icon(Icons.auto_awesome_rounded,
                          size: 16, color: Colors.green.shade600)
                      : null,
                ),
                items: [
                  for (final o in operators)
                    DropdownMenuItem(
                      value: o.id,
                      child: Text('${o.name} · ${o.country}', overflow: TextOverflow.ellipsis),
                    ),
                ],
                onChanged: (v) => setState(() {
                  _operatorId = v;
                  _bundleId = null;
                  _detected = false;
                  _error = null;
                }),
              ),

              if (!_detected && !_detecting && _msisdn.text.trim().length > 5) ...[
                const SizedBox(height: 8),
                Text(t('topup.notDetectedBody'), style: TextStyle(fontSize: 12, color: muted)),
              ],
              if (_international) ...[
                const SizedBox(height: 10),
                _Info(
                  icon: Icons.public_rounded,
                  title: t('topup.international'),
                  body: t('topup.internationalBody', {'country': _country ?? '—'}),
                ),
              ],
            ]),
          ),

          const SizedBox(height: 18),

          // Airtime or bundle. Segmented rather than a dropdown because there
          // are exactly two and the choice changes what the rest of the card is.
          SegmentedButton<bool>(
            segments: [
              ButtonSegment(value: false, label: Text(t('topup.topUpTab'))),
              ButtonSegment(value: true, label: Text(t('topup.bundleTab'))),
            ],
            selected: {_bundleTab},
            onSelectionChanged: (s) => setState(() {
              _bundleTab = s.first;
              _bundleId = null;
            }),
          ),
          const SizedBox(height: 14),

          if (!_bundleTab)
            GlassCard(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                GlassField(
                  controller: _amount,
                  label: t('topup.amount'),
                  icon: Icons.payments_rounded,
                  keyboardType: const TextInputType.numberWithOptions(decimal: true),
                  ltr: true,
                  onChanged: (_) => setState(() => _error = null),
                ),
                if (op != null) ...[
                  const SizedBox(height: 8),
                  Text(
                    t('topup.range', {'min': money(op.minAmount), 'max': money(op.maxAmount)}),
                    style: TextStyle(fontSize: 12, color: muted),
                  ),
                  const SizedBox(height: 10),
                  Wrap(
                    spacing: 8,
                    runSpacing: 8,
                    children: [
                      for (final quick in _quickAmounts(op))
                        ActionChip(
                          label: Text(money(quick)),
                          onPressed: () => setState(() => _amount.text = quick),
                        ),
                    ],
                  ),
                ],
              ]),
            )
          else if (_operatorId == null)
            EmptyState(
              icon: Icons.sim_card_rounded,
              title: t('topup.notDetected'),
              body: t('topup.notDetectedBody'),
            )
          else
            bundles.when(
              loading: () => const Center(
                child: Padding(padding: EdgeInsets.all(24), child: CircularProgressIndicator()),
              ),
              error: (e, _) => LoadFailed(
                message: apiErrorMessage(e),
                onRetry: () => ref.invalidate(bundlesProvider(_operatorId)),
              ),
              data: (rows) => rows.isEmpty
                  ? EmptyState(
                      icon: Icons.inbox_rounded,
                      title: t('topup.noBundles'),
                      body: op == null
                          ? t('topup.noBundlesBody', {'min': '—', 'max': '—'})
                          : t('topup.noBundlesBody', {
                              'min': money(op.minAmount),
                              'max': money(op.maxAmount),
                            }),
                    )
                  : Column(
                      children: [
                        for (final b in rows)
                          _BundleTile(
                            bundle: b,
                            selected: b.id == _bundleId,
                            validity: t('topup.validity', {'days': b.validityDays}),
                            onTap: () => setState(() {
                              _bundleId = b.id;
                              _error = null;
                            }),
                          ),
                      ],
                    ),
            ),

          const SizedBox(height: 18),
          GradientButton(
            label: _busy
                ? t('topup.sending')
                : t('topup.send', {
                    'total': bundle != null
                        ? money(bundle.price, asset: 'PKR')
                        : (_amount.text.trim().isEmpty
                            ? ''
                            : money(_amount.text.trim(), asset: 'PKR')),
                  }).trim(),
            icon: Icons.send_rounded,
            loading: _busy,
            onPressed: op == null || _busy || (_bundleTab && bundle == null)
                ? null
                : () => _send(t, op, bundle),
          ),

          const SizedBox(height: 26),
          Text(t('topup.history').toUpperCase(),
              style: TextStyle(
                  fontSize: 10, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted)),
          const SizedBox(height: 8),
          history.when(
            loading: () => const SizedBox(height: 40, child: Center(child: CircularProgressIndicator(strokeWidth: 2))),
            error: (e, _) => LoadFailed(
              message: apiErrorMessage(e),
              onRetry: () => ref.invalidate(topupHistoryProvider),
            ),
            data: (rows) => rows.isEmpty
                ? EmptyState(
                    icon: Icons.history_rounded,
                    title: t('topup.noHistory'),
                    body: t('topup.noHistoryBody'),
                  )
                : Column(children: [for (final r in rows.take(8)) _HistoryRow(topup: r)]),
          ),
        ]),
      ],
    );
  }

  Widget _receipt(Translator t, Topup sent) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return ListView(
      padding: const EdgeInsets.fromLTRB(20, 24, 20, 32),
      children: [
        FadeInColumn(children: [
          GlassCard(
            child: Column(children: [
              Icon(Icons.check_circle_rounded, size: 44, color: Colors.green.shade600),
              const SizedBox(height: 10),
              Text(t('topup.sent'),
                  style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w800)),
              const SizedBox(height: 4),
              Text(
                t('topup.sentBody', {
                  'msisdn': sent.msisdn,
                  'amount': money(sent.amount, asset: sent.asset),
                }),
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 13, color: muted),
              ),
              if (sent.replayed) ...[
                const SizedBox(height: 10),
                Text(t('topup.replayed'),
                    textAlign: TextAlign.center,
                    style: TextStyle(fontSize: 12, color: muted, fontStyle: FontStyle.italic)),
              ],
              const SizedBox(height: 16),
              _KeyValue(label: t('topup.notDetected'), value: sent.operatorName),
              if (sent.bundleName != null)
                _KeyValue(label: t('topup.bundleTab'), value: sent.bundleName!),
              _KeyValue(label: t('bill.fee'), value: money(sent.fee, asset: sent.asset)),
              _KeyValue(
                label: t('bill.total'),
                value: money(sent.total, asset: sent.asset),
                bold: true,
              ),
              if (sent.operatorRef != null)
                _KeyValue(label: t('topup.reference'), value: sent.operatorRef!),
              const SizedBox(height: 8),
              StatusPill(sent.status),
            ]),
          ),
          const SizedBox(height: 18),
          GradientButton(label: t('topup.again'), icon: Icons.refresh_rounded, onPressed: _reset),
          const SizedBox(height: 10),
          TextButton(onPressed: () => context.go('/pay'), child: Text(t('action.done'))),
        ]),
      ],
    );
  }
}

/// Four amounts inside the operator's own range.
///
/// Derived rather than hard-coded, because the range is per-operator and an
/// international operator's floor can sit above a domestic one's ceiling. A
/// fixed 100/250/500/1000 row would show four chips that all fail validation.
List<String> _quickAmounts(Operator op) {
  final min = double.tryParse(op.minAmount) ?? 50;
  final max = double.tryParse(op.maxAmount) ?? 5000;
  const steps = [0.1, 0.25, 0.5, 1.0];
  final out = <String>[];
  for (final s in steps) {
    final raw = min + (max - min) * s;
    // Rounded to a round number, then clamped back inside the range — a chip
    // rounded *up* past the ceiling is a chip that cannot be used.
    final rounded = (raw / 50).round() * 50;
    final value = rounded.clamp(min.ceil(), max.floor());
    final text = value.toStringAsFixed(0);
    if (!out.contains(text)) out.add(text);
  }
  return out;
}

class _BundleTile extends StatelessWidget {
  const _BundleTile({
    required this.bundle,
    required this.selected,
    required this.validity,
    required this.onTap,
  });
  final Bundle bundle;
  final bool selected;
  final String validity;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final primary = Theme.of(context).colorScheme.primary;
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.65);
    return Card(
      elevation: 0,
      margin: const EdgeInsets.only(bottom: 8),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(14),
        side: BorderSide(
          color: selected ? primary : primary.withValues(alpha: 0.12),
          width: selected ? 1.6 : 1,
        ),
      ),
      child: ListTile(
        onTap: onTap,
        title: Text(bundle.name, style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 14)),
        subtitle: Text('${bundle.summary} · $validity',
            style: TextStyle(fontSize: 12, color: muted)),
        trailing: Money(bundle.price, 'PKR', size: 14),
      ),
    );
  }
}

class _HistoryRow extends StatelessWidget {
  const _HistoryRow({required this.topup});
  final Topup topup;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.65);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 8),
      child: Row(children: [
        Avatar(topup.operatorName),
        const SizedBox(width: 12),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Directionality(
              textDirection: TextDirection.ltr,
              child: Text(topup.msisdn,
                  style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 13)),
            ),
            Text(
              '${topup.bundleName ?? topup.operatorName} · ${shortDate(topup.createdAt)}',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 11, color: muted),
            ),
          ]),
        ),
        Column(crossAxisAlignment: CrossAxisAlignment.end, children: [
          Money(topup.total, topup.asset, direction: 'out', size: 14),
          const SizedBox(height: 2),
          StatusPill(topup.status),
        ]),
      ]),
    );
  }
}

class _KeyValue extends StatelessWidget {
  const _KeyValue({required this.label, required this.value, this.bold = false});
  final String label;
  final String value;
  final bool bold;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 5),
      child: Row(children: [
        Expanded(child: Text(label, style: TextStyle(fontSize: 13, color: bold ? null : muted))),
        const SizedBox(width: 12),
        Directionality(
          textDirection: TextDirection.ltr,
          child: Text(
            value,
            textAlign: TextAlign.end,
            style: TextStyle(
              fontSize: bold ? 16 : 13,
              fontWeight: bold ? FontWeight.w800 : FontWeight.w600,
              fontFeatures: const [FontFeature.tabularFigures()],
            ),
          ),
        ),
      ]),
    );
  }
}

class _Info extends StatelessWidget {
  const _Info({required this.icon, required this.title, required this.body});
  final IconData icon;
  final String title;
  final String body;

  @override
  Widget build(BuildContext context) {
    final primary = Theme.of(context).colorScheme.primary;
    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: primary.withValues(alpha: 0.08),
        borderRadius: BorderRadius.circular(12),
      ),
      child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Icon(icon, size: 16, color: primary),
        const SizedBox(width: 8),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(title, style: TextStyle(fontWeight: FontWeight.w700, fontSize: 13, color: primary)),
            const SizedBox(height: 2),
            Text(body, style: const TextStyle(fontSize: 12)),
          ]),
        ),
      ]),
    );
  }
}
