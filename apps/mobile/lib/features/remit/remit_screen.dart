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

/// `/remit` — send abroad (mobile screen 32).
///
/// ## A quote is a held rate, so it is never cached and never auto-refreshed
///
/// `POST /remit/quote` returns options with an `expiresAt`. The screen requotes
/// only when the user changes something, and when a quote lapses it says so and
/// stops — it does not silently fetch a new one. Silently refreshing is how a
/// person taps Send on 280.50 and gets charged against 279.10: the number under
/// their thumb changed between the decision and the tap.
///
/// The countdown is therefore honest rather than decorative. When it reaches
/// zero the Send button goes, and the only way forward is a deliberate refresh.
///
/// ## Delivery methods are compared, not chosen from a menu
///
/// Bank, wallet and cash differ in fee, rate and speed at the same time. A
/// dropdown makes that a three-variable comparison held in the head; three cards
/// side by side make it a glance. Unavailable methods stay visible and greyed,
/// because "cash pickup is not offered on this corridor" is information, and a
/// missing row is just a missing row.
class RemitScreen extends ConsumerStatefulWidget {
  const RemitScreen({super.key});

  @override
  ConsumerState<RemitScreen> createState() => _RemitScreenState();
}

class _RemitScreenState extends ConsumerState<RemitScreen> {
  final _amount = TextEditingController();
  final _name = TextEditingController();
  final _detail = TextEditingController();
  final _saveAs = TextEditingController();

  String? _corridorId;
  List<QuoteOption> _options = const [];
  String? _selectedQuoteId;
  Timer? _tick;
  Duration _remaining = Duration.zero;

  bool _quoting = false;
  bool _busy = false;
  bool _save = false;
  String? _error;
  String? _idemKey;

  @override
  void dispose() {
    _tick?.cancel();
    _amount.dispose();
    _name.dispose();
    _detail.dispose();
    _saveAs.dispose();
    super.dispose();
  }

  QuoteOption? get _selected {
    for (final o in _options) {
      if (o.quoteId == _selectedQuoteId) return o;
    }
    return null;
  }

  bool get _expired => _options.isNotEmpty && _remaining <= Duration.zero;

  void _startCountdown() {
    _tick?.cancel();
    final expiry = _options.isEmpty ? null : DateTime.tryParse(_options.first.expiresAt);
    if (expiry == null) return;

    void update() {
      if (!mounted) return;
      final left = expiry.difference(DateTime.now());
      setState(() => _remaining = left.isNegative ? Duration.zero : left);
      if (left.isNegative) _tick?.cancel();
    }

    update();
    _tick = Timer.periodic(const Duration(seconds: 1), (_) => update());
  }

  Future<void> _quote() async {
    final corridorId = _corridorId;
    final amount = _amount.text.trim();
    if (corridorId == null || amount.isEmpty) return;
    if ((double.tryParse(amount) ?? 0) <= 0) {
      setState(() => _error = t_(ref)('error.amountInvalid'));
      return;
    }

    setState(() {
      _quoting = true;
      _error = null;
      _options = const [];
      _selectedQuoteId = null;
      // A new quote is a new attempt. Reusing the key across quotes would let a
      // corrected amount replay the transfer priced at the *old* one.
      _idemKey = null;
    });

    try {
      final options =
          await ref.read(m04RepoProvider).quote(corridorId: corridorId, sendAmount: amount);
      if (!mounted) return;
      setState(() {
        _options = options;
        // Preselect the cheapest *available* option rather than the first: the
        // server returns them in corridor order, which is not a ranking.
        final available = options.where((o) => o.available).toList()
          ..sort((a, b) => a.fee.compareTo(b.fee));
        _selectedQuoteId = available.isEmpty ? null : available.first.quoteId;
        _quoting = false;
      });
      _startCountdown();
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = apiErrorMessage(e);
        _quoting = false;
      });
    }
  }

  Future<void> _send(Translator t) async {
    final option = _selected;
    if (option == null) return;
    if (_name.text.trim().isEmpty) {
      setState(() => _error = t('error.nameRequired'));
      return;
    }
    if (_detail.text.trim().isEmpty) {
      setState(() => _error = t('error.amountInvalid'));
      return;
    }

    setState(() {
      _busy = true;
      _error = null;
      _idemKey ??= newIdempotencyKey('remit');
    });

    try {
      final sent = await ref.read(m04RepoProvider).send(
            quoteId: option.quoteId,
            recipientName: _name.text.trim(),
            recipientDetail: _detail.text.trim(),
            saveAs: _save && _saveAs.text.trim().isNotEmpty ? _saveAs.text.trim() : null,
            idempotencyKey: _idemKey!,
          );
      if (!mounted) return;
      ref.invalidate(remitHistoryProvider);
      // Straight to tracking. A confirmation screen here would be a dead end the
      // user has to leave before they can watch the thing they just started.
      context.go('/remit/${sent.id}');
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
    final corridors = ref.watch(corridorsProvider);
    final history = ref.watch(remitHistoryProvider);

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/pay')),
        title: Text(t('remit.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.7,
        child: SafeArea(
          child: corridors.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(
              child: Padding(padding: const EdgeInsets.all(24), child: ErrorBanner(apiErrorMessage(e))),
            ),
            data: (rows) {
              if (rows.isEmpty) {
                return EmptyState(
                  icon: Icons.public_off_rounded,
                  title: t('remit.noCorridors'),
                  body: t('remit.noCorridorsBody'),
                );
              }
              final corridor = _corridor(rows);

              return ListView(
                padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
                children: [
                  FadeInColumn(children: [
                    if (_error != null) ...[ErrorBanner(_error!), const SizedBox(height: 14)],

                    GlassCard(
                      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                        DropdownButtonFormField<String>(
                          initialValue: _corridorId,
                          isExpanded: true,
                          decoration: InputDecoration(
                            labelText: t('remit.corridor'),
                            border: const OutlineInputBorder(),
                          ),
                          items: [
                            for (final c in rows)
                              DropdownMenuItem(
                                value: c.id,
                                child: Text(
                                  '${c.sendCountry} → ${c.receiveCountry} · ${c.sendAsset} → ${c.receiveAsset}',
                                  overflow: TextOverflow.ellipsis,
                                ),
                              ),
                          ],
                          onChanged: (v) => setState(() {
                            _corridorId = v;
                            _options = const [];
                            _selectedQuoteId = null;
                            _idemKey = null;
                            _tick?.cancel();
                          }),
                        ),
                        const SizedBox(height: 14),
                        GlassField(
                          controller: _amount,
                          label: '${t('remit.youSend')}'
                              '${corridor == null ? '' : ' (${corridor.sendAsset})'}',
                          icon: Icons.payments_rounded,
                          keyboardType: const TextInputType.numberWithOptions(decimal: true),
                          ltr: true,
                          onChanged: (_) => setState(() {
                            _error = null;
                            // The old quote priced a different amount. Leaving it
                            // on screen next to the new number is the single
                            // most misleading thing this screen could do.
                            _options = const [];
                            _selectedQuoteId = null;
                            _idemKey = null;
                            _tick?.cancel();
                          }),
                        ),
                        const SizedBox(height: 14),
                        GradientButton(
                          label: _quoting ? t('remit.quoting') : t('remit.compare'),
                          icon: Icons.compare_arrows_rounded,
                          loading: _quoting,
                          height: 48,
                          onPressed: corridor == null || _amount.text.trim().isEmpty || _quoting
                              ? null
                              : _quote,
                        ),
                      ]),
                    ),

                    const SizedBox(height: 18),

                    if (_options.isEmpty && !_quoting)
                      Padding(
                        padding: const EdgeInsets.symmetric(vertical: 12),
                        child: Text(t('remit.enterAmount'),
                            textAlign: TextAlign.center,
                            style: TextStyle(fontSize: 13, color: muted)),
                      ),

                    if (_options.isNotEmpty) ...[
                      _CountdownBar(
                        remaining: _remaining,
                        expired: _expired,
                        t: t,
                        onRefresh: _quote,
                      ),
                      const SizedBox(height: 12),
                      for (final o in _options)
                        _QuoteCard(
                          option: o,
                          corridor: corridor,
                          selected: o.quoteId == _selectedQuoteId,
                          expired: _expired,
                          t: t,
                          onTap: o.available && !_expired
                              ? () => setState(() => _selectedQuoteId = o.quoteId)
                              : null,
                        ),
                      const SizedBox(height: 18),
                    ],

                    if (_selected != null && !_expired) ...[
                      GlassCard(
                        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                          GlassField(
                            controller: _name,
                            label: t('remit.recipientName'),
                            icon: Icons.person_outline_rounded,
                            onChanged: (_) => setState(() => _error = null),
                          ),
                          const SizedBox(height: 14),
                          GlassField(
                            controller: _detail,
                            label: t('remit.recipientDetail'),
                            icon: Icons.account_balance_rounded,
                            // An account number. Mirroring it in Urdu would show
                            // the user digits in an order no bank would accept.
                            ltr: true,
                            onChanged: (_) => setState(() => _error = null),
                          ),
                          const SizedBox(height: 4),
                          Text(t('remit.recipientDetailHint'),
                              style: TextStyle(fontSize: 11, color: muted)),
                          CheckboxListTile(
                            value: _save,
                            onChanged: (v) => setState(() => _save = v ?? false),
                            controlAffinity: ListTileControlAffinity.leading,
                            contentPadding: EdgeInsets.zero,
                            title: Text(t('remit.saveRecipient'),
                                style: const TextStyle(fontSize: 14)),
                          ),
                          if (_save)
                            GlassField(
                              controller: _saveAs,
                              label: t('remit.saveRecipientHint'),
                              icon: Icons.bookmark_outline_rounded,
                            ),
                        ]),
                      ),
                      const SizedBox(height: 16),
                      GradientButton(
                        label: _busy
                            ? t('remit.sending')
                            : t('remit.send', {
                                'amount': money(_selected!.sendAmount,
                                    asset: corridor?.sendAsset ?? ''),
                              }),
                        icon: Icons.send_rounded,
                        loading: _busy,
                        onPressed: _busy ? null : () => _send(t),
                      ),
                    ],

                    const SizedBox(height: 26),
                    Text(t('remit.history').toUpperCase(),
                        style: TextStyle(
                            fontSize: 10,
                            letterSpacing: 1.1,
                            fontWeight: FontWeight.w700,
                            color: muted)),
                    const SizedBox(height: 8),
                    history.when(
                      loading: () => const SizedBox(
                        height: 40,
                        child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
                      ),
                      error: (e, _) => LoadFailed(
                        message: apiErrorMessage(e),
                        onRetry: () => ref.invalidate(remitHistoryProvider),
                      ),
                      data: (sent) => sent.isEmpty
                          ? const SizedBox.shrink()
                          : Column(
                              children: [
                                for (final r in sent.take(6))
                                  _RemitRow(
                                    remittance: r,
                                    onTap: () => context.go('/remit/${r.id}'),
                                  ),
                              ],
                            ),
                    ),
                  ]),
                ],
              );
            },
          ),
        ),
      ),
    );
  }

  Corridor? _corridor(List<Corridor> all) {
    for (final c in all) {
      if (c.id == _corridorId) return c;
    }
    return null;
  }
}

/// `ref.read` shortcut for the two places that translate outside `build`.
Translator t_(WidgetRef ref) => ref.read(tProvider);

/// The held-rate clock.
///
/// Turns amber under a minute and red at zero. It is the only countdown in the
/// app allowed to disable a primary action, which is why it is this loud.
class _CountdownBar extends StatelessWidget {
  const _CountdownBar({
    required this.remaining,
    required this.expired,
    required this.t,
    required this.onRefresh,
  });
  final Duration remaining;
  final bool expired;
  final Translator t;
  final VoidCallback onRefresh;

  @override
  Widget build(BuildContext context) {
    final error = Theme.of(context).colorScheme.error;
    final tone = expired
        ? error
        : remaining.inSeconds < 60
            ? Colors.orange.shade700
            : Theme.of(context).colorScheme.primary;

    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
      decoration: BoxDecoration(
        color: tone.withValues(alpha: 0.10),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: tone.withValues(alpha: 0.3)),
      ),
      child: Row(children: [
        Icon(expired ? Icons.timer_off_rounded : Icons.timer_rounded, size: 16, color: tone),
        const SizedBox(width: 8),
        Expanded(
          child: Text(
            expired
                ? t('remit.quoteExpiredBody')
                : t('remit.quoteExpires', {'minutes': remaining.inMinutes + 1}),
            style: TextStyle(fontSize: 12, color: tone, fontWeight: FontWeight.w600),
          ),
        ),
        if (expired)
          TextButton(onPressed: onRefresh, child: Text(t('remit.requote'))),
      ]),
    );
  }
}

class _QuoteCard extends StatelessWidget {
  const _QuoteCard({
    required this.option,
    required this.corridor,
    required this.selected,
    required this.expired,
    required this.t,
    required this.onTap,
  });
  final QuoteOption option;
  final Corridor? corridor;
  final bool selected;
  final bool expired;
  final Translator t;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final primary = Theme.of(context).colorScheme.primary;
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final usable = option.available && !expired;

    return Opacity(
      opacity: usable ? 1 : 0.55,
      child: Card(
        elevation: 0,
        margin: const EdgeInsets.only(bottom: 10),
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(16),
          side: BorderSide(
            color: selected ? primary : primary.withValues(alpha: 0.12),
            width: selected ? 1.8 : 1,
          ),
        ),
        child: InkWell(
          borderRadius: BorderRadius.circular(16),
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Row(children: [
                Icon(deliveryIcon(option.delivery), size: 18, color: primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(deliveryLabel(t, option.delivery),
                      style: const TextStyle(fontWeight: FontWeight.w700)),
                ),
                if (selected) Icon(Icons.check_circle_rounded, size: 18, color: primary),
              ]),
              const SizedBox(height: 10),
              Row(children: [
                Expanded(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Text(t('remit.theyGet'), style: TextStyle(fontSize: 11, color: muted)),
                    const SizedBox(height: 2),
                    Money(option.receiveAmount, corridor?.receiveAsset ?? '', size: 19),
                  ]),
                ),
                Column(crossAxisAlignment: CrossAxisAlignment.end, children: [
                  Text(t('remit.fee'), style: TextStyle(fontSize: 11, color: muted)),
                  const SizedBox(height: 2),
                  Money(option.fee, corridor?.sendAsset ?? '', size: 14),
                ]),
              ]),
              const SizedBox(height: 8),
              Row(children: [
                Icon(Icons.schedule_rounded, size: 13, color: muted),
                const SizedBox(width: 5),
                Text(
                  option.available ? arrivalPhrase(t, option.estimatedMinutes) : t('remit.unavailable'),
                  style: TextStyle(fontSize: 11, color: muted),
                ),
                const Spacer(),
                // The mid-market rate is shown beside the offered one because
                // the spread is the product's actual price, and hiding it is the
                // industry habit this app is meant not to copy.
                Text(
                  '${t('remit.rate')} ${option.rate} · ${t('remit.midRate', {'rate': option.midRate})}',
                  style: TextStyle(fontSize: 10, color: muted),
                ),
              ]),
            ]),
          ),
        ),
      ),
    );
  }
}

class _RemitRow extends StatelessWidget {
  const _RemitRow({required this.remittance, required this.onTap});
  final Remittance remittance;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.65);
    return ListTile(
      onTap: onTap,
      contentPadding: EdgeInsets.zero,
      leading: Avatar(remittance.recipientName),
      title: Text(remittance.recipientName,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 13)),
      subtitle: Text(
        '${remittance.receiveAsset} · ${shortDate(remittance.createdAt)}',
        style: TextStyle(fontSize: 11, color: muted),
      ),
      trailing: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
        Money(remittance.sendAmount, remittance.sendAsset, direction: 'out', size: 13),
        const SizedBox(height: 2),
        StatusPill(remittance.status),
      ]),
    );
  }
}

/// "in about 20 min" / "in about 3 h" / "in about 2 days".
///
/// Minutes past an hour stop being information and start being noise: "in about
/// 1,440 min" is technically the delivery estimate and practically unreadable.
String arrivalPhrase(Translator t, int minutes) {
  if (minutes < 90) return t('remit.arrives', {'minutes': minutes});
  if (minutes < 60 * 24) return t('remit.arrivesHours', {'hours': (minutes / 60).round()});
  return t('remit.arrivesDays', {'days': (minutes / (60 * 24)).round()});
}

String deliveryLabel(Translator t, String method) {
  final key = 'delivery.$method';
  final label = t(key);
  return label == key ? method : label;
}

/// Keyed on the `delivery_method` enum: `wallet`, `bank`, `cash_pickup`.
IconData deliveryIcon(String method) => switch (method) {
      'bank' => Icons.account_balance_rounded,
      'wallet' => Icons.account_balance_wallet_rounded,
      'cash_pickup' => Icons.storefront_rounded,
      _ => Icons.send_rounded,
    };
