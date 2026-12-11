import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/cards_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';
import 'card_widgets.dart';

/// `/cards/:id/controls` — channel toggles, limits and PIN (mobile screen 37).
///
/// ## Toggles save immediately; limits save on a button
///
/// Not an inconsistency. A toggle is a single, reversible, instantly
/// understandable change — making someone flip it and then press Save is two
/// actions for one decision. A limit is a *number being typed*, and saving on
/// every keystroke would write 5, then 50, then 500, briefly setting a cap far
/// below what the user meant while a purchase might be in flight.
///
/// ## Save sends the whole set, merchant-type limits included (P5.11)
///
/// `PUT /limits` replaces the card's limits. This screen used to send only the
/// daily and monthly caps it had fields for, so saving silently deleted every
/// per-merchant-type limit — invisible, because nothing showed them. P05 asks
/// for "limits per day/month/MCC"; the MCC half now has rows here, and the save
/// always carries all three kinds.
class CardControlsScreen extends ConsumerStatefulWidget {
  const CardControlsScreen({super.key, required this.id});

  final String id;

  @override
  ConsumerState<CardControlsScreen> createState() => _CardControlsScreenState();
}

class _CardControlsScreenState extends ConsumerState<CardControlsScreen> {
  String _daily = '';
  String _monthly = '';
  bool _seeded = false;

  /// Merchant-type caps being edited: MCC, window, amount.
  List<({String mcc, String window, String amount})> _mcc = [];

  bool _busy = false;
  String? _error;
  String? _saved;

  /// The reason a step-up is being asked for, or null.
  ///
  /// `POST /cards/:id/pin` carries `@RequiresStepUp()`, so setting a PIN without
  /// an elevated token is refused. This screen shipped without that path in its
  /// first draft — `cards.pinStepUp` was a key nothing referenced, which is what
  /// gave it away.
  String? _stepUpFor;

  final _pin = TextEditingController();

  @override
  void dispose() {
    _pin.dispose();
    super.dispose();
  }

  Future<void> _run(Future<void> Function() action, {String? flash, String? stepUpReason}) async {
    setState(() {
      _busy = true;
      _error = null;
      _saved = null;
      _stepUpFor = null;
    });
    try {
      await action();
      ref
        ..invalidate(cardDetailProvider(widget.id))
        ..invalidate(cardsProvider);
      if (mounted && flash != null) setState(() => _saved = flash);
    } catch (e) {
      if (!mounted) return;
      // The server's refusal, not the client's guess. `stepUpReason` is supplied
      // only by callers on a gated route, so a step-up from anywhere else would
      // still surface as an ordinary error rather than a silent prompt.
      if (isStepUp(e) && stepUpReason != null) {
        setState(() => _stepUpFor = stepUpReason);
      } else {
        setState(() => _error = apiErrorMessage(e));
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final detail = ref.watch(cardDetailProvider(widget.id));

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/cards/${widget.id}')),
        title: Text(t('cards.controlsTitle')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.6,
        child: SafeArea(
          child: detail.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(
              child: Padding(
                padding: const EdgeInsets.all(24),
                child: LoadFailed(
                  message: apiErrorMessage(e),
                  onRetry: () => ref.invalidate(cardDetailProvider(widget.id)),
                ),
              ),
            ),
            data: (d) {
              // Seeded from the server once. `d` is the source of truth; these
              // two strings are the in-flight edit, and re-seeding them on every
              // rebuild would undo the user's typing mid-keystroke.
              if (!_seeded) {
                _daily = d.limits
                        .where((l) => l.window == 'daily' && l.mcc == null)
                        .map((l) => l.amount)
                        .firstOrNull ??
                    '';
                _monthly = d.limits
                        .where((l) => l.window == 'monthly' && l.mcc == null)
                        .map((l) => l.amount)
                        .firstOrNull ??
                    '';
                _mcc = [
                  for (final l in d.limits.where((l) => l.mcc != null))
                    (mcc: l.mcc!, window: l.window, amount: l.amount),
                ];
                _seeded = true;
              }

              final c = d.controls;
              void toggle(String key, bool next) =>
                  _run(() => ref.read(cardsRepoProvider).setControls(widget.id, {key: next}));

              // One entry per merchant type the sandbox knows, labelled by its
              // category so "5812" is not the only thing a person sees.
              final merchants = ref.watch(simMerchantsProvider).valueOrNull ?? const [];
              final categories = <String, String>{
                for (final m in merchants) m.mcc: '${m.category[0].toUpperCase()}${m.category.substring(1)} · ${m.mcc}',
              };
              void toggleBlocked(String mcc) {
                final next = c.blockedMccs.contains(mcc)
                    ? c.blockedMccs.where((m) => m != mcc).toList()
                    : [...c.blockedMccs, mcc];
                _run(() => ref.read(cardsRepoProvider).setControls(widget.id, {'blockedMccs': next}));
              }

              return Translations(
                t: t,
                child: ListView(
                  padding: const EdgeInsets.fromLTRB(20, 8, 20, 40),
                  children: [
                    GlassCard(
                      child: Column(children: [
                        ControlToggle(
                          icon: Icons.language_rounded,
                          label: t('cards.channelOnline'),
                          description: t('cards.channelOnlineBody'),
                          value: c.online,
                          busy: _busy,
                          onChanged: (v) => toggle('online', v),
                        ),
                        ControlToggle(
                          icon: Icons.storefront_rounded,
                          label: t('cards.channelPos'),
                          description: t('cards.channelPosBody'),
                          value: c.pos,
                          busy: _busy,
                          onChanged: (v) => toggle('pos', v),
                        ),
                        ControlToggle(
                          icon: Icons.local_atm_rounded,
                          label: t('cards.channelAtm'),
                          description: t('cards.channelAtmBody'),
                          value: c.atm,
                          busy: _busy,
                          onChanged: (v) => toggle('atm', v),
                        ),
                        ControlToggle(
                          icon: Icons.contactless_rounded,
                          label: t('cards.channelContactless'),
                          description: t('cards.channelContactlessBody'),
                          value: c.contactless,
                          busy: _busy,
                          onChanged: (v) => toggle('contactless', v),
                        ),
                        ControlToggle(
                          icon: Icons.public_rounded,
                          label: t('cards.channelInternational'),
                          description: t('cards.channelInternationalBody'),
                          value: c.international,
                          busy: _busy,
                          onChanged: (v) => toggle('international', v),
                        ),
                      ]),
                    ),

                    const SizedBox(height: 22),
                    Text(t('cards.limits').toUpperCase(),
                        style: TextStyle(
                            fontSize: 11,
                            letterSpacing: 1.1,
                            fontWeight: FontWeight.w700,
                            color: muted)),
                    const SizedBox(height: 8),
                    GlassCard(
                      child: Column(children: [
                        LimitSlider(
                          label: t('cards.limitDaily'),
                          hint: t('cards.limitDailyHint'),
                          asset: d.card.asset,
                          value: _daily,
                          max: 5000,
                          spent: d.usage.dailySpent,
                          onChanged: (v) => setState(() => _daily = v),
                        ),
                        const SizedBox(height: 10),
                        LimitSlider(
                          label: t('cards.limitMonthly'),
                          hint: t('cards.limitMonthlyHint'),
                          asset: d.card.asset,
                          value: _monthly,
                          max: 50000,
                          spent: d.usage.monthlySpent,
                          onChanged: (v) => setState(() => _monthly = v),
                        ),
                        const SizedBox(height: 16),
                        // --- Per merchant type (P5.11) ----------------------
                        Align(
                          alignment: AlignmentDirectional.centerStart,
                          child: Text(t('cards.mccLimits'),
                              style: const TextStyle(fontWeight: FontWeight.w700)),
                        ),
                        Align(
                          alignment: AlignmentDirectional.centerStart,
                          child: Text(t('cards.mccLimitsBody'),
                              style: TextStyle(fontSize: 12, color: muted)),
                        ),
                        const SizedBox(height: 8),
                        if (_mcc.isEmpty)
                          Align(
                            alignment: AlignmentDirectional.centerStart,
                            child: Text(t('cards.mccNone'), style: TextStyle(fontSize: 12, color: muted)),
                          ),
                        for (var i = 0; i < _mcc.length; i++)
                          Padding(
                            padding: const EdgeInsets.only(bottom: 8),
                            child: Row(children: [
                              Expanded(
                                flex: 5,
                                child: DropdownButtonFormField<String>(
                                  initialValue: categories.containsKey(_mcc[i].mcc) ? _mcc[i].mcc : null,
                                  isExpanded: true,
                                  decoration: InputDecoration(labelText: t('cards.mccCategory'), isDense: true),
                                  items: [
                                    for (final e in categories.entries)
                                      DropdownMenuItem(
                                        value: e.key,
                                        child: Text(e.value, overflow: TextOverflow.ellipsis),
                                      ),
                                  ],
                                  onChanged: (v) => setState(() => _mcc[i] =
                                      (mcc: v ?? _mcc[i].mcc, window: _mcc[i].window, amount: _mcc[i].amount)),
                                ),
                              ),
                              const SizedBox(width: 6),
                              Expanded(
                                flex: 3,
                                child: DropdownButtonFormField<String>(
                                  initialValue: _mcc[i].window,
                                  isExpanded: true,
                                  decoration: InputDecoration(labelText: t('cards.mccWindow'), isDense: true),
                                  items: [
                                    DropdownMenuItem(value: 'daily', child: Text(t('cards.windowDaily'))),
                                    DropdownMenuItem(value: 'monthly', child: Text(t('cards.windowMonthly'))),
                                  ],
                                  onChanged: (v) => setState(() => _mcc[i] =
                                      (mcc: _mcc[i].mcc, window: v ?? 'monthly', amount: _mcc[i].amount)),
                                ),
                              ),
                              const SizedBox(width: 6),
                              Expanded(
                                flex: 3,
                                child: TextFormField(
                                  key: ValueKey('mcc-amount-$i'),
                                  initialValue: _mcc[i].amount,
                                  keyboardType: const TextInputType.numberWithOptions(decimal: true),
                                  decoration: InputDecoration(labelText: t('cards.amount'), isDense: true),
                                  onChanged: (v) => _mcc[i] = (mcc: _mcc[i].mcc, window: _mcc[i].window, amount: v),
                                ),
                              ),
                              IconButton(
                                tooltip: t('cards.mccRemove'),
                                icon: const Icon(Icons.delete_outline_rounded),
                                onPressed: () => setState(() => _mcc.removeAt(i)),
                              ),
                            ]),
                          ),
                        Align(
                          alignment: AlignmentDirectional.centerStart,
                          child: TextButton.icon(
                            onPressed: categories.isEmpty
                                ? null
                                : () => setState(() => _mcc = [
                                      ..._mcc,
                                      (mcc: categories.keys.first, window: 'monthly', amount: ''),
                                    ]),
                            icon: const Icon(Icons.add_rounded),
                            label: Text(t('cards.mccAdd')),
                          ),
                        ),
                        const SizedBox(height: 8),
                        GradientButton(
                          label: t('action.save'),
                          icon: Icons.save_rounded,
                          onPressed: _busy
                              ? null
                              : () => _run(
                                    () => ref.read(cardsRepoProvider).setLimits(widget.id, [
                                      // An empty field means "no limit", which is
                                      // a removal rather than a zero — a zero cap
                                      // would decline every purchase.
                                      if (_daily.trim().isNotEmpty)
                                        {'window': 'daily', 'amount': _daily.trim()},
                                      if (_monthly.trim().isNotEmpty)
                                        {'window': 'monthly', 'amount': _monthly.trim()},
                                      // The whole set, every time — see the note
                                      // at the top of this class.
                                      for (final r in _mcc.where((r) => r.amount.trim().isNotEmpty))
                                        {'window': r.window, 'mcc': r.mcc, 'amount': r.amount.trim()},
                                    ]).then((_) {}),
                                    flash: t('cards.limitsSaved'),
                                  ),
                        ),
                      ]),
                    ),

                    // --- Blocked merchant types (P5.11) ----------------------
                    const SizedBox(height: 22),
                    Text(t('cards.blockedMccs').toUpperCase(),
                        style: TextStyle(
                            fontSize: 11,
                            letterSpacing: 1.1,
                            fontWeight: FontWeight.w700,
                            color: muted)),
                    const SizedBox(height: 4),
                    Text(t('cards.blockedMccsBody'), style: TextStyle(fontSize: 12, color: muted)),
                    const SizedBox(height: 8),
                    Wrap(spacing: 8, runSpacing: 8, children: [
                      for (final e in categories.entries)
                        FilterChip(
                          label: Text(e.value),
                          selected: c.blockedMccs.contains(e.key),
                          avatar: c.blockedMccs.contains(e.key) ? const Icon(Icons.block_rounded, size: 16) : null,
                          showCheckmark: false,
                          onSelected: _busy ? null : (_) => toggleBlocked(e.key),
                        ),
                    ]),

                    const SizedBox(height: 22),
                    Text(t('cards.pin').toUpperCase(),
                        style: TextStyle(
                            fontSize: 11,
                            letterSpacing: 1.1,
                            fontWeight: FontWeight.w700,
                            color: muted)),
                    const SizedBox(height: 8),
                    GlassCard(
                      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                        Text(t('cards.pinHint'), style: TextStyle(fontSize: 12, color: muted)),
                        const SizedBox(height: 10),
                        TextField(
                          controller: _pin,
                          keyboardType: TextInputType.number,
                          obscureText: true,
                          maxLength: 4,
                          decoration: InputDecoration(labelText: t('cards.pin'), isDense: true),
                          onChanged: (_) => setState(() {}),
                        ),
                        const SizedBox(height: 6),
                        GradientButton(
                          label: d.card.hasPin ? t('cards.pinSet') : t('cards.pinUnset'),
                          icon: Icons.password_rounded,
                          onPressed: _busy || _pin.text.length != 4
                              ? null
                              : () => _run(
                                    () => ref
                                        .read(cardsRepoProvider)
                                        .setPin(widget.id, _pin.text)
                                        .then((_) => _pin.clear()),
                                    flash: t('cards.pinSaved'),
                                    stepUpReason:
                                        t('cards.pinStepUp', {'last4': d.card.last4}),
                                  ),
                        ),
                      ]),
                    ),

                    if (_stepUpFor != null) ...[
                      const SizedBox(height: 14),
                      StepUpPrompt(
                        reason: _stepUpFor!,
                        t: t,
                        // Retry the PIN once the step-up lands.
                        onVerified: () => _run(
                          () => ref
                              .read(cardsRepoProvider)
                              .setPin(widget.id, _pin.text)
                              .then((_) => _pin.clear()),
                          flash: t('cards.pinSaved'),
                          stepUpReason: _stepUpFor,
                        ),
                      ),
                    ],
                    if (_error != null) ...[const SizedBox(height: 14), ErrorBanner(_error!)],
                    if (_saved != null) ...[
                      const SizedBox(height: 14),
                      // A live region, so a screen reader hears the outcome
                      // rather than only sighted users seeing a green line.
                      Semantics(
                        liveRegion: true,
                        child: Row(children: [
                          const Icon(Icons.check_circle_rounded, size: 18, color: Colors.green),
                          const SizedBox(width: 8),
                          Text(_saved!, style: const TextStyle(fontSize: 13)),
                        ]),
                      ),
                    ],
                  ],
                ),
              );
            },
          ),
        ),
      ),
    );
  }
}
