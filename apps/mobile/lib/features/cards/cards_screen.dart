import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/card_models.dart' as api;
import '../../core/cards_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';
import 'card_widgets.dart';

/// `/cards` — the card carousel with a quick freeze (mobile screen 34).
///
/// ## A carousel, because the screens doc asks for one and cards deserve it
///
/// "swipe between cards" is the note on screen 34, and it is the right shape: a
/// card is a physical object people recognise by its face, so a list of text
/// rows would throw away the one thing that makes them tellable apart at a
/// glance. `PageView` with a viewport fraction shows the neighbours peeking in,
/// which is what makes the swipe discoverable without a coach mark.
///
/// ## Freeze is on this screen, not only inside the card
///
/// Freezing is the thing people do in a hurry — a card is missing, a
/// subscription is charging, something looks wrong. Making that two taps deep
/// behind a detail screen is the difference between a control people use and one
/// they remember exists afterwards.
class CardsScreen extends ConsumerStatefulWidget {
  const CardsScreen({super.key});

  @override
  ConsumerState<CardsScreen> createState() => _CardsScreenState();
}

class _CardsScreenState extends ConsumerState<CardsScreen> {
  final _pages = PageController(viewportFraction: 0.86);
  int _page = 0;
  String? _busyId;

  @override
  void dispose() {
    _pages.dispose();
    super.dispose();
  }

  Future<void> _toggleFreeze(api.Card card) async {
    setState(() => _busyId = card.id);
    try {
      await ref.read(cardsRepoProvider).freeze(card.id, card.status != 'frozen');
      ref
        ..invalidate(cardsProvider)
        ..invalidate(cardDetailProvider(card.id));
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(apiErrorMessage(e))));
      }
    } finally {
      if (mounted) setState(() => _busyId = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final cards = ref.watch(cardsProvider);

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/home')),
        title: Text(t('cards.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      floatingActionButton: FloatingActionButton.extended(
        onPressed: () => context.go('/cards/new'),
        icon: const Icon(Icons.add_rounded),
        label: Text(t('cards.newCard')),
      ),
      body: AuroraBackground(
        intensity: 0.7,
        child: SafeArea(
          child: cards.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(
              child: Padding(
                padding: const EdgeInsets.all(24),
                child: LoadFailed(
                  message: apiErrorMessage(e),
                  onRetry: () => ref.invalidate(cardsProvider),
                ),
              ),
            ),
            data: (rows) {
              if (rows.isEmpty) {
                return Center(
                  child: Padding(
                    padding: const EdgeInsets.all(32),
                    child: Column(mainAxisSize: MainAxisSize.min, children: [
                      Icon(Icons.credit_card_off_rounded, size: 44, color: muted),
                      const SizedBox(height: 14),
                      Text(t('cards.noCards'),
                          style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
                      const SizedBox(height: 6),
                      Text(t('cards.noCardsBody'),
                          textAlign: TextAlign.center,
                          style: TextStyle(fontSize: 13, color: muted)),
                      const SizedBox(height: 18),
                      GradientButton(
                        label: t('cards.createFirst'),
                        icon: Icons.add_rounded,
                        onPressed: () => context.go('/cards/new'),
                      ),
                    ]),
                  ),
                );
              }

              final current = rows[_page.clamp(0, rows.length - 1)];
              final frozen = current.status == 'frozen';

              return RefreshIndicator(
                onRefresh: () async => ref.invalidate(cardsProvider),
                child: ListView(
                  padding: const EdgeInsets.fromLTRB(0, 8, 0, 96),
                  physics: const AlwaysScrollableScrollPhysics(),
                  children: [
                    SizedBox(
                      height: 210,
                      child: PageView.builder(
                        controller: _pages,
                        itemCount: rows.length,
                        onPageChanged: (i) => setState(() => _page = i),
                        itemBuilder: (context, i) {
                          final card = rows[i];
                          return Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 8),
                            child: GestureDetector(
                              onTap: () => context.go('/cards/${card.id}'),
                              child: CardArt(
                                card: card,
                                t: t,
                                dimmed: card.status == 'frozen' || card.singleUseConsumed,
                              ),
                            ),
                          );
                        },
                      ),
                    ),

                    if (rows.length > 1) ...[
                      const SizedBox(height: 12),
                      Row(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          for (var i = 0; i < rows.length; i++)
                            Container(
                              width: i == _page ? 18 : 6,
                              height: 6,
                              margin: const EdgeInsets.symmetric(horizontal: 3),
                              decoration: BoxDecoration(
                                borderRadius: BorderRadius.circular(3),
                                color: i == _page
                                    ? Theme.of(context).colorScheme.primary
                                    : muted?.withValues(alpha: 0.4),
                              ),
                            ),
                        ],
                      ),
                      const SizedBox(height: 6),
                      Center(
                        child: Text(t('cards.swipeHint'),
                            style: TextStyle(fontSize: 12, color: muted)),
                      ),
                    ],

                    const SizedBox(height: 16),
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 20),
                      child: Row(children: [
                        Expanded(
                          child: OutlinedButton.icon(
                            // Disabled *only* while its own request is in
                            // flight. Keying on the id rather than a bare bool
                            // means swiping to another card during a slow freeze
                            // does not leave the new card's button dead.
                            onPressed: _busyId == current.id
                                ? null
                                : () => _toggleFreeze(current),
                            icon: Icon(frozen
                                ? Icons.lock_open_rounded
                                : Icons.ac_unit_rounded),
                            label: Text(frozen ? t('cards.unfreeze') : t('cards.freeze')),
                          ),
                        ),
                        const SizedBox(width: 10),
                        Expanded(
                          child: FilledButton.icon(
                            onPressed: () => context.go('/cards/${current.id}'),
                            icon: const Icon(Icons.chevron_right_rounded),
                            label: Text(t('cards.detailTitle')),
                          ),
                        ),
                      ]),
                    ),

                    if (frozen)
                      Padding(
                        padding: const EdgeInsets.fromLTRB(20, 14, 20, 0),
                        child: GlassCard(
                          child: Row(children: [
                            const Icon(Icons.ac_unit_rounded, size: 18),
                            const SizedBox(width: 10),
                            Expanded(child: Text(t('cards.frozenBanner'))),
                          ]),
                        ),
                      ),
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
