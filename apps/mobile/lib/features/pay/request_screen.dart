import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/payments_repo.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import 'pay_widgets.dart';

/// `/pay/request` — ask for money, or split a bill (mobile screen 22).
///
/// ## Three ways to divide, because bills divide three ways
///
/// Evenly, by shares (a couple counts as two), or exact amounts. The server has
/// implemented all three since P3.5 with seventeen tests behind the arithmetic;
/// the web client offered only "evenly" for a whole phase, so two thirds of a
/// tested capability sat unreachable.
///
/// The arithmetic stays on the server regardless. What is shown here is a
/// preview — `splitAmounts()` decides where the stray minor unit lands, and it
/// gives it to the organiser rather than charging a friend an extra cent.
///
/// ## Exact amounts have to add up, and say so while you type
///
/// Per-person inputs invite shares that miss the total. The answer is not to
/// withhold the feature but to make the mismatch impossible to miss and
/// impossible to submit: a running difference, and a disabled button until it
/// reconciles.
class RequestScreen extends ConsumerStatefulWidget {
  const RequestScreen({super.key});
  @override
  ConsumerState<RequestScreen> createState() => _RequestScreenState();
}

enum _Mode { one, split }

class _RequestScreenState extends ConsumerState<RequestScreen> {
  final _amount = TextEditingController();
  final _note = TextEditingController();

  _Mode _mode = _Mode.one;
  String _method = 'even';
  bool _includeMe = true;
  final _people = <(ResolvedRecipient, String)>[];
  final _values = <String, TextEditingController>{};
  bool _picking = true;
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _amount.dispose();
    _note.dispose();
    for (final c in _values.values) {
      c.dispose();
    }
    super.dispose();
  }

  double get _typedTotal => _people.fold(
        0,
        (sum, p) => sum + (double.tryParse(_values[p.$2]?.text.trim() ?? '') ?? 0),
      );

  bool get _customReconciles {
    if (_mode != _Mode.split || _method != 'custom') return true;
    final bill = double.tryParse(_amount.text.trim()) ?? 0;
    return (bill - _typedTotal).abs() < 0.005;
  }

  bool get _valid =>
      _people.isNotEmpty &&
      RegExp(r'^\d+(\.\d{1,2})?$').hasMatch(_amount.text.trim()) &&
      (double.tryParse(_amount.text.trim()) ?? 0) > 0 &&
      _customReconciles;

  Future<void> _submit() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    final repo = ref.read(paymentsRepoProvider);
    final handles = _people.map((p) => p.$2).toList();
    try {
      final created = _mode == _Mode.split
          ? await repo.split(
              handles: handles,
              asset: 'USD',
              total: _amount.text.trim(),
              method: _method,
              amounts: {for (final h in handles) h: _values[h]?.text.trim() ?? '0'},
              shares: {for (final h in handles) h: int.tryParse(_values[h]?.text.trim() ?? '') ?? 1},
              includeMe: _includeMe,
              note: _note.text.trim(),
              idempotencyKey: newIdempotencyKey('split'),
            )
          : await repo.request(
              // `from`, not `to` — you request money *from* people. The web
              // client had this backwards and every submit 400'd.
              from: handles,
              asset: 'USD',
              amount: _amount.text.trim(),
              note: _note.text.trim(),
              idempotencyKey: newIdempotencyKey('req'),
            );
      if (!mounted) return;
      context.go('/pay/request/${created.id}');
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
        leading: BackButton(onPressed: () => context.go('/pay')),
        title: Text(t('mp.req.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.7,
        child: SafeArea(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
            children: [
              _Segmented(
                options: [(_Mode.one, t('mp.req.one')), (_Mode.split, t('mp.req.split'))],
                value: _mode,
                onChange: (m) => setState(() {
                  _mode = m;
                  // A single request needs one person; a split usually needs
                  // several, so the picker stays open for it.
                  _picking = _people.isEmpty || m == _Mode.split;
                }),
              ),
              const SizedBox(height: 20),
              if (_error != null) ...[ErrorBanner(_error!), const SizedBox(height: 12)],

              if (_people.isNotEmpty) ...[
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    for (final p in _people)
                      Chip(
                        avatar: Avatar(p.$1.displayName, radius: 12),
                        label: Text(p.$1.displayName),
                        onDeleted: () => setState(() {
                          _people.remove(p);
                          _values.remove(p.$2)?.dispose();
                        }),
                      ),
                    if (!_picking)
                      ActionChip(
                        avatar: const Icon(Icons.add_rounded, size: 16),
                        label: Text(t('mp.req.add')),
                        onPressed: () => setState(() => _picking = true),
                      ),
                  ],
                ),
                const SizedBox(height: 16),
              ],

              if (_picking)
                RecipientPicker(
                  onScan: () => context.go('/pay/scan?next=/pay/request'),
                  onPick: (r, h) => setState(() {
                    if (!_people.any((p) => p.$2 == h)) {
                      _people.add((r, h));
                      _values[h] = TextEditingController();
                    }
                    if (_mode == _Mode.one) _picking = false;
                  }),
                ),

              if (_people.isNotEmpty) ...[
                const SizedBox(height: 20),
                GlassField(
                  controller: _amount,
                  label: _mode == _Mode.split ? t('mp.req.total') : t('mp.req.amount'),
                  icon: Icons.attach_money_rounded,
                  keyboardType: const TextInputType.numberWithOptions(decimal: true),
                  onChanged: (_) => setState(() {}),
                ),

                if (_mode == _Mode.split) ...[
                  const SizedBox(height: 16),
                  _Segmented(
                    options: [
                      ('even', t('mp.req.even')),
                      ('shares', t('mp.req.shares')),
                      ('custom', t('mp.req.exact')),
                    ],
                    value: _method,
                    onChange: (m) => setState(() => _method = m),
                  ),
                  const SizedBox(height: 12),

                  if (_method != 'even')
                    for (final p in _people)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 10),
                        child: Row(children: [
                          Expanded(child: Text(p.$1.displayName, overflow: TextOverflow.ellipsis)),
                          SizedBox(
                            width: 110,
                            child: TextField(
                              controller: _values[p.$2],
                              textAlign: TextAlign.end,
                              keyboardType: TextInputType.numberWithOptions(
                                decimal: _method == 'custom',
                              ),
                              decoration: InputDecoration(
                                isDense: true,
                                hintText: _method == 'custom' ? '0.00' : '1',
                                border: const OutlineInputBorder(),
                              ),
                              onChanged: (_) => setState(() {}),
                            ),
                          ),
                        ]),
                      ),

                  // `custom` already carries the organiser's share in the typed
                  // numbers, so offering to add another head would double-count.
                  if (_method != 'custom')
                    SwitchListTile(
                      contentPadding: EdgeInsets.zero,
                      value: _includeMe,
                      onChanged: (v) => setState(() => _includeMe = v),
                      title: Text(t('mp.req.me')),
                      subtitle: Text(
                        t('mp.req.meHint'),
                        style: TextStyle(fontSize: 12, color: muted),
                      ),
                    ),

                  if (_method == 'custom' && (double.tryParse(_amount.text.trim()) ?? 0) > 0)
                    _Reconciliation(
                      difference: (double.tryParse(_amount.text.trim()) ?? 0) - _typedTotal,
                      muted: muted,
                    ),

                  if (_method == 'even' && (double.tryParse(_amount.text.trim()) ?? 0) > 0)
                    _EvenPreview(
                      bill: double.parse(_amount.text.trim()),
                      heads: _people.length + (_includeMe ? 1 : 0),
                      muted: muted,
                    ),
                ],

                const SizedBox(height: 16),
                GlassField(
                  controller: _note,
                  label: t('mp.req.for'),
                  icon: Icons.chat_bubble_outline_rounded,
                ),
                const SizedBox(height: 24),
                GradientButton(
                  label: _mode == _Mode.split
                      ? (_people.length == 1 ? t('mp.req.ask1') : t('mp.req.askN', {'count': _people.length}))
                      : t('mp.req.submit', {'amount': _amount.text.trim().isEmpty ? '0.00' : _amount.text.trim()}),
                  loading: _busy,
                  onPressed: _valid && !_busy ? _submit : null,
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

class _Segmented<T> extends StatelessWidget {
  const _Segmented({required this.options, required this.value, required this.onChange});
  final List<(T, String)> options;
  final T value;
  final ValueChanged<T> onChange;

  @override
  Widget build(BuildContext context) {
    final primary = Theme.of(context).colorScheme.primary;
    return Container(
      padding: const EdgeInsets.all(4),
      decoration: BoxDecoration(
        color: primary.withValues(alpha: 0.07),
        borderRadius: BorderRadius.circular(12),
      ),
      child: Row(
        children: [
          for (final (v, label) in options)
            Expanded(
              child: GestureDetector(
                onTap: () => onChange(v),
                child: AnimatedContainer(
                  duration: const Duration(milliseconds: 180),
                  padding: const EdgeInsets.symmetric(vertical: 10),
                  decoration: BoxDecoration(
                    color: v == value ? Theme.of(context).colorScheme.surface : Colors.transparent,
                    borderRadius: BorderRadius.circular(9),
                  ),
                  child: Text(
                    label,
                    textAlign: TextAlign.center,
                    style: TextStyle(
                      fontSize: 13,
                      fontWeight: v == value ? FontWeight.w700 : FontWeight.w500,
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

/// The running difference on a custom split — shown while typing, because the
/// useful moment to say "you are 5.00 short" is then, not after a bounced submit.
class _Reconciliation extends ConsumerWidget {
  const _Reconciliation({required this.difference, this.muted});
  final double difference;
  final Color? muted;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final ok = difference.abs() < 0.005;
    final colour = ok ? const Color(0xFF059669) : const Color(0xFFB45309);
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.only(top: 8),
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: colour.withValues(alpha: 0.09),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: colour.withValues(alpha: 0.3)),
      ),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text(
          ok
              ? t('mp.req.exactOk')
              : difference > 0
                  ? t('mp.req.left', {'amount': difference.toStringAsFixed(2)})
                  : t('mp.req.over', {'amount': difference.abs().toStringAsFixed(2)}),
          style: TextStyle(fontWeight: FontWeight.w700, color: colour),
        ),
        const SizedBox(height: 2),
        Text(
          t('mp.req.exactNote'),
          style: TextStyle(fontSize: 11, color: muted),
        ),
      ]),
    );
  }
}

class _EvenPreview extends ConsumerWidget {
  const _EvenPreview({required this.bill, required this.heads, this.muted});
  final double bill;
  final int heads;
  final Color? muted;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    if (heads == 0) return const SizedBox.shrink();
    final each = (bill / heads);
    return Padding(
      padding: const EdgeInsets.only(top: 8),
      child: Text(
        t('mp.req.evenPreview', {'heads': heads, 'each': each.toStringAsFixed(2)}),
        style: TextStyle(fontSize: 12, color: muted),
      ),
    );
  }
}
