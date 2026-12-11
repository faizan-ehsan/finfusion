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

/// `/cards/:id/order` — post the plastic, then track it (mobile screen 38).
///
/// ## One screen for both halves
///
/// Ordering and tracking are the same screen because they are the same question
/// asked at two moments: *where is my card?* Before the order it is a form;
/// after it, a timeline. Splitting them would mean a route that 404s for anyone
/// who has not ordered yet and a second route nobody can find afterwards.
///
/// ## A virtual card is told, not hidden from
///
/// The detail screen only offers this for a physical card, but the URL is
/// reachable directly — from a notification, a back-stack, a typo. It answers
/// with an explanation rather than an error, because "there is no plastic to
/// post" is information, and a 404 is not.
class CardOrderScreen extends ConsumerStatefulWidget {
  const CardOrderScreen({super.key, required this.id});

  final String id;

  @override
  ConsumerState<CardOrderScreen> createState() => _CardOrderScreenState();
}

class _CardOrderScreenState extends ConsumerState<CardOrderScreen> {
  final _name = TextEditingController();
  final _line1 = TextEditingController();
  final _line2 = TextEditingController();
  final _city = TextEditingController();
  final _postcode = TextEditingController();
  String _country = 'PK';

  bool _busy = false;
  String? _error;

  late String _idem = DateTime.now().microsecondsSinceEpoch.toString();

  @override
  void dispose() {
    for (final c in [_name, _line1, _line2, _city, _postcode]) {
      c.dispose();
    }
    super.dispose();
  }

  bool get _complete =>
      _name.text.trim().isNotEmpty &&
      _line1.text.trim().isNotEmpty &&
      _city.text.trim().isNotEmpty &&
      _postcode.text.trim().isNotEmpty;

  Future<void> _place() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await ref.read(cardsRepoProvider).order(
            cardId: widget.id,
            recipientName: _name.text.trim(),
            line1: _line1.text.trim(),
            line2: _line2.text.trim(),
            city: _city.text.trim(),
            postcode: _postcode.text.trim(),
            country: _country,
            idempotencyKey: _idem,
          );
      ref.invalidate(cardDetailProvider(widget.id));
      if (mounted) {
        setState(() => _idem = DateTime.now().microsecondsSinceEpoch.toString());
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
    final detail = ref.watch(cardDetailProvider(widget.id));

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/cards/${widget.id}')),
        title: Text(t('cards.orderTitle')),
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
              if (d.physicalOrder != null) {
                return ListView(
                  padding: const EdgeInsets.fromLTRB(20, 8, 20, 40),
                  children: [
                    Text(t('cards.orderPlaced'),
                        style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
                    const SizedBox(height: 14),
                    GlassCard(child: DeliveryTracker(order: d.physicalOrder!, t: t)),
                  ],
                );
              }

              if (d.card.type != 'physical') {
                return Center(
                  child: Padding(
                    padding: const EdgeInsets.all(32),
                    child: EmptyState(
                      icon: Icons.credit_card_rounded,
                      title: t('cards.orderTitle'),
                      body: t('cards.orderVirtualOnly'),
                    ),
                  ),
                );
              }

              return ListView(
                padding: const EdgeInsets.fromLTRB(20, 8, 20, 40),
                children: [
                  Text(t('cards.orderBody'), style: TextStyle(fontSize: 13, color: muted)),
                  const SizedBox(height: 16),
                  for (final field in [
                    (_name, t('cards.recipientName'), TextInputType.name),
                    (_line1, t('cards.line1'), TextInputType.streetAddress),
                    (_line2, t('cards.line2'), TextInputType.streetAddress),
                    (_city, t('cards.city'), TextInputType.text),
                    (_postcode, t('cards.postcode'), TextInputType.text),
                  ])
                    Padding(
                      padding: const EdgeInsets.only(bottom: 12),
                      child: TextField(
                        controller: field.$1,
                        keyboardType: field.$3,
                        decoration: InputDecoration(labelText: field.$2, isDense: true),
                        onChanged: (_) => setState(() {}),
                      ),
                    ),
                  DropdownButtonFormField<String>(
                    initialValue: _country,
                    // "United Arab Emirates" does not fit a phone-width
                    // dropdown at its natural size; see the note on the channel
                    // picker in `card_detail_screen.dart`.
                    isExpanded: true,
                    decoration: InputDecoration(labelText: t('cards.country'), isDense: true),
                    // Country names are copy, not codes. `scan-untranslated`
                    // flagged the four hard-coded English ones, and it was right
                    // to: a Pakistani user reading an Urdu form should not have
                    // to pick their own country out of an English list. The
                    // *value* stays the ISO code, which is what the server wants.
                    items: [
                      for (final code in const ['PK', 'AE', 'GB', 'US'])
                        DropdownMenuItem(value: code, child: Text(t('country.$code'))),
                    ],
                    onChanged: (v) => setState(() => _country = v!),
                  ),
                  if (_error != null) ...[const SizedBox(height: 14), ErrorBanner(_error!)],
                  const SizedBox(height: 22),
                  GradientButton(
                    label: t('cards.placeOrder'),
                    icon: Icons.local_shipping_rounded,
                    onPressed: _busy || !_complete ? null : _place,
                  ),
                ],
              );
            },
          ),
        ),
      ),
    );
  }
}
