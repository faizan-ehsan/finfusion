import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/growth_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../widgets/ui_kit.dart';
import 'grow_widgets.dart';

/// Screen 40 — the Grow hub: the tab's root, and the entry to savings (41–43),
/// rewards (44), missions (45), referrals (46), the nano-loan (47, 48),
/// statements (49) and the agent app. The points balance sits on top, because
/// it is the number that changes most often.
class GrowHubScreen extends ConsumerWidget {
  const GrowHubScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final hub = ref.watch(rewardsHubProvider);
    // Literal `context.go('/…')` calls rather than a path column, so
    // `verify-mobile-screens.mjs` can see that each feature is linked from here.
    final tiles = <(String, IconData, String, String, VoidCallback)>[
      ('savings', Icons.savings_outlined, t('g.home.tile.savings.title'), t('g.home.tile.savings.desc'), () => context.go('/savings')),
      ('rewards', Icons.card_giftcard_rounded, t('g.home.tile.rewards.title'), t('g.home.tile.rewards.desc'), () => context.go('/rewards')),
      ('missions', Icons.emoji_events_outlined, t('g.rw.missions'), t('g.ms.intro'), () => context.go('/rewards/missions')),
      ('referrals', Icons.group_add_outlined, t('g.home.tile.referrals.title'), t('g.home.tile.referrals.desc'), () => context.go('/referrals')),
      ('loans', Icons.payments_outlined, t('g.home.tile.loans.title'), t('g.home.tile.loans.desc'), () => context.go('/loans')),
      ('statements', Icons.description_outlined, t('g.home.tile.statements.title'), t('g.home.tile.statements.desc'), () => context.go('/statements')),
      ('agent', Icons.storefront_outlined, t('g.home.tile.agent.title'), t('g.home.tile.agent.desc'), () => context.go('/agent')),
    ];
    return GrowPage(
      title: t('g.home.grow'),
      back: '/home',
      onRefresh: () async => ref.invalidate(rewardsHubProvider),
      children: [
        hub.maybeWhen(
          data: (h) => GlassCard(
            onTap: () => context.go('/rewards'),
            child: Row(children: [
              const Icon(Icons.auto_awesome_rounded, size: 32),
              const SizedBox(width: 14),
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(t('g.rw.points')),
                  Text('${h.points.balance}', style: const TextStyle(fontSize: 26, fontWeight: FontWeight.w800)),
                  Text(t('g.rw.worth', {'value': h.points.value})),
                ]),
              ),
              const Icon(Icons.chevron_right_rounded),
            ]),
          ),
          orElse: () => const SizedBox.shrink(),
        ),
        const SizedBox(height: 12),
        for (final (id, icon, title, body, open) in tiles)
          LineItem(
            key: Key('grow-$id'),
            icon: icon,
            title: title,
            subtitle: body,
            trailing: const Icon(Icons.chevron_right_rounded),
            onTap: open,
          ),
      ],
    );
  }
}
