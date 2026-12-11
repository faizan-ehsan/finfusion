import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/cards_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/money_repo.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import 'card_widgets.dart';

/// `/cards/new` — create a card (mobile screen 35).
///
/// ## The secrets are shown once, on this screen, and never cached
///
/// `POST /cards` returns the PAN and CVV in its response. They live in this
/// widget's state for exactly as long as this screen does — no provider, no
/// cache, no route parameter. Navigating away loses them, which is correct: the
/// card can be revealed again from its detail screen behind a security check,
/// and a number that survived navigation would survive a screenshot too.
class CreateCardScreen extends ConsumerStatefulWidget {
  const CreateCardScreen({super.key});

  @override
  ConsumerState<CreateCardScreen> createState() => _CreateCardScreenState();
}

class _CreateCardScreenState extends ConsumerState<CreateCardScreen> {
  String _type = 'virtual';
  String _asset = 'USD';
  String _artKey = 'graphite';
  String? _merchantLock;
  final _label = TextEditingController();

  bool _busy = false;
  String? _error;
  IssuedCard? _issued;

  /// Minted once per attempt, not per call.
  ///
  /// A retry of *this* attempt must reuse it or a flaky network issues two
  /// cards. A fresh attempt gets a fresh one, which is why it is regenerated in
  /// `_create` only after a success clears the form.
  late String _idem = DateTime.now().microsecondsSinceEpoch.toString();

  @override
  void dispose() {
    _label.dispose();
    super.dispose();
  }

  Future<void> _create() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final card = await ref.read(cardsRepoProvider).create(
            type: _type,
            asset: _asset,
            label: _label.text.trim().isEmpty ? null : _label.text.trim(),
            artKey: _artKey,
            merchantLock: _merchantLock,
            idempotencyKey: _idem,
          );
      ref.invalidate(cardsProvider);
      if (mounted) {
        setState(() {
          _issued = card;
          _idem = DateTime.now().microsecondsSinceEpoch.toString();
        });
      }
    } catch (e) {
      if (mounted) setState(() => _error = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final merchants = ref.watch(simMerchantsProvider);
    final wallets = ref.watch(walletsProvider);

    if (_issued != null) return _IssuedView(issued: _issued!, t: t);

    // Fiat only — the service refuses anything else, and offering a choice the
    // server will reject is a form that lies.
    const fiat = {'USD', 'EUR', 'PKR', 'GBP', 'AED'};
    final assets = (wallets.valueOrNull?.wallets ?? [])
        .map((w) => w.asset)
        .where(fiat.contains)
        .toSet()
        .toList()
      ..sort();
    final currencies = assets.isEmpty ? ['USD'] : assets;

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/cards')),
        title: Text(t('cards.createTitle')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.6,
        child: SafeArea(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
            children: [
              Text(t('cards.type'),
                  style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 13)),
              const SizedBox(height: 8),
              /*
               * Tappable tiles rather than `RadioListTile`.
               *
               * Two reasons, one of them the analyzer's. Flutter deprecated
               * `groupValue`/`onChanged` on the radio widgets in favour of a
               * `RadioGroup` ancestor, and `flutter analyze` says so — and a
               * warning that is left standing is a warning the next real one
               * hides behind.
               *
               * The better reason is the touch target. A radio is a 20px circle
               * with a label beside it; here the whole tile is the control,
               * which is what the web screen does too, and what anyone picking a
               * card type on a phone expects to be able to press.
               *
               * `Semantics(selected:)` keeps what the radio was giving away for
               * free — a screen reader still hears which option is chosen.
               */
              for (final option in const [
                ('virtual', Icons.bolt_rounded),
                ('disposable', Icons.lock_clock_rounded),
                ('physical', Icons.credit_card_rounded),
              ])
                Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: Semantics(
                    selected: _type == option.$1,
                    button: true,
                    child: InkWell(
                      borderRadius: BorderRadius.circular(12),
                      onTap: () => setState(() => _type = option.$1),
                      child: Container(
                        padding: const EdgeInsets.all(14),
                        decoration: BoxDecoration(
                          borderRadius: BorderRadius.circular(12),
                          border: Border.all(
                            width: _type == option.$1 ? 2 : 1,
                            color: _type == option.$1
                                ? Theme.of(context).colorScheme.primary
                                : Theme.of(context).dividerColor,
                          ),
                        ),
                        child: Row(children: [
                          Icon(
                            option.$2,
                            size: 20,
                            color: _type == option.$1
                                ? Theme.of(context).colorScheme.primary
                                : muted,
                          ),
                          const SizedBox(width: 12),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(t('cards.type${_cap(option.$1)}'),
                                    style: const TextStyle(fontWeight: FontWeight.w600)),
                                Text(t('cards.type${_cap(option.$1)}Body'),
                                    style: TextStyle(fontSize: 12, color: muted)),
                              ],
                            ),
                          ),
                          if (_type == option.$1)
                            Icon(Icons.check_circle_rounded,
                                size: 20, color: Theme.of(context).colorScheme.primary),
                        ]),
                      ),
                    ),
                  ),
                ),

              const SizedBox(height: 12),
              DropdownButtonFormField<String>(
                initialValue: currencies.contains(_asset) ? _asset : currencies.first,
                isExpanded: true,
                decoration: InputDecoration(labelText: t('cards.currency')),
                items: [
                  for (final c in currencies) DropdownMenuItem(value: c, child: Text(c)),
                ],
                onChanged: (v) => setState(() => _asset = v!),
              ),

              const SizedBox(height: 12),
              TextField(
                controller: _label,
                maxLength: 40,
                decoration: InputDecoration(
                  labelText: t('cards.label'),
                  helperText: t('cards.labelHint'),
                ),
              ),

              const SizedBox(height: 8),
              Text(t('cards.design'),
                  style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 13)),
              const SizedBox(height: 8),
              Wrap(
                spacing: 10,
                children: [
                  for (final entry in cardArt.entries)
                    GestureDetector(
                      onTap: () => setState(() => _artKey = entry.key),
                      child: Semantics(
                        selected: _artKey == entry.key,
                        label: entry.key,
                        child: Container(
                          width: 56,
                          height: 36,
                          decoration: BoxDecoration(
                            borderRadius: BorderRadius.circular(8),
                            gradient: LinearGradient(colors: entry.value),
                            border: Border.all(
                              width: _artKey == entry.key ? 2.5 : 1,
                              color: _artKey == entry.key
                                  ? Theme.of(context).colorScheme.primary
                                  : Colors.white24,
                            ),
                          ),
                        ),
                      ),
                    ),
                ],
              ),

              const SizedBox(height: 18),
              DropdownButtonFormField<String?>(
                initialValue: _merchantLock,
                isExpanded: true,
                decoration: InputDecoration(
                  labelText: t('cards.lockToMerchant'),
                  helperText: t('cards.lockToMerchantHint'),
                ),
                items: [
                  DropdownMenuItem<String?>(value: null, child: Text(t('cards.noLock'))),
                  for (final m in merchants.valueOrNull ?? [])
                    DropdownMenuItem<String?>(
                      value: m.id,
                      child: Text(m.name, overflow: TextOverflow.ellipsis),
                    ),
                ],
                onChanged: (v) => setState(() => _merchantLock = v),
              ),

              if (_error != null) ...[
                const SizedBox(height: 14),
                ErrorBanner(_error!),
              ],

              const SizedBox(height: 22),
              GradientButton(
                label: _busy ? t('cards.creating') : t('cards.create'),
                icon: Icons.add_card_rounded,
                onPressed: _busy ? null : _create,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// The one moment the secrets are on screen.
///
/// Shown expanded rather than behind a reveal tap: the user asked for this card
/// a second ago, which is the strongest proof of intent they will ever have, and
/// making them tap again to see what they just created is friction that buys
/// nothing.
class _IssuedView extends StatelessWidget {
  const _IssuedView({required this.issued, required this.t});

  final IssuedCard issued;
  final Translator t;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final warn = Theme.of(context).colorScheme.tertiary;

    return Scaffold(
      appBar: AppBar(
        automaticallyImplyLeading: false,
        title: Text(t('cards.created')),
        backgroundColor: Colors.transparent,
      ),
      body: AuroraBackground(
        intensity: 0.6,
        child: SafeArea(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
            children: [
              Text(t('cards.createdBody'), style: TextStyle(fontSize: 13, color: muted)),
              const SizedBox(height: 16),
              CardArt(card: issued.card, t: t),
              const SizedBox(height: 18),
              GlassCard(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  _Secret(label: t('cards.number'), value: formatPan(issued.pan)),
                  const Divider(height: 22),
                  Row(children: [
                    Expanded(child: _Secret(label: t('cards.cvv'), value: issued.cvv)),
                    Expanded(
                      child: _Secret(
                        label: t('cards.expiry'),
                        value: expiryLabel(issued.card.expMonth, issued.card.expYear),
                      ),
                    ),
                  ]),
                ]),
              ),
              const SizedBox(height: 12),
              Row(children: [
                Icon(Icons.warning_amber_rounded, size: 16, color: warn),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(t('cards.saveDetails'),
                      style: TextStyle(fontSize: 12, color: warn)),
                ),
              ]),
              const SizedBox(height: 22),
              GradientButton(
                label: t('action.done'),
                icon: Icons.check_rounded,
                onPressed: () => context.go('/cards/${issued.card.id}'),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _Secret extends StatelessWidget {
  const _Secret({required this.label, required this.value});

  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(label.toUpperCase(),
            style: TextStyle(fontSize: 10, letterSpacing: 1.1, color: muted)),
        const SizedBox(height: 4),
        // A card number is a number: forced LTR so its groups do not reverse in
        // an Urdu layout.
        Directionality(
          textDirection: TextDirection.ltr,
          child: SelectableText(
            value,
            style: const TextStyle(
              fontSize: 16,
              fontFeatures: [FontFeature.tabularFigures()],
              fontWeight: FontWeight.w600,
            ),
          ),
        ),
      ],
    );
  }
}

String _cap(String s) => s[0].toUpperCase() + s.substring(1);
