import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/payments_models.dart';
import '../../core/payments_repo.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';

/// `/pay` — the Pay tab root (mobile screen 18).
///
/// ## A grid, not a list
///
/// Eleven destinations is too many for a list to stay scannable and too few to
/// need search. A grid puts every action one thumb-reach apart and lets the
/// icons do the discrimination, which is how people actually find "the one with
/// the QR" without reading.
///
/// ## The three M04 tiles, and why this comment is worth keeping
///
/// Bills, Top-up and Remittance used to be greyed chips under a heading reading
/// "COMING WITH BILLS & REMITTANCE", with a comment here explaining that they
/// "say when they arrive instead of failing when tapped".
///
/// P4.11 built all three — and the chips stayed. So for the length of one
/// commit the app shipped nine working screens **and a screen telling the user
/// they did not exist yet**, with every route reachable only by typing a URL.
/// `flutter analyze` was clean, 33 tests passed, and a gate that checked the
/// routes were *registered* reported 54/54.
///
/// A promise in the UI is a claim like any other, and a stale one is the same
/// fault as a stale comment or a stale `known-gaps.md` entry — except this one
/// is the only kind the user can read. The lesson is in
/// `scripts/verify-mobile-screens.mjs`, which now asserts every M04 route is
/// linked from outside its own feature: **registered is not reachable.**
class PayHubScreen extends ConsumerWidget {
  const PayHubScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final recent = ref.watch(contactsProvider);

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/home')),
        title: Text(t('mp.hub.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.8,
        child: SafeArea(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
            children: [
              const DemoBanner(),
              const SizedBox(height: 16),

              FadeInColumn(
                children: [
                  GradientTitle(t('mp.hub.heading')),
                  const SizedBox(height: 4),
                  Text(
                    t('mp.hub.subtitle'),
                    style: TextStyle(
                      color: Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7),
                    ),
                  ),
                  const SizedBox(height: 20),

                  GridView.count(
                    crossAxisCount: 2,
                    shrinkWrap: true,
                    physics: const NeverScrollableScrollPhysics(),
                    mainAxisSpacing: 12,
                    crossAxisSpacing: 12,
                    childAspectRatio: 1.35,
                    children: const [
                      _Action(
                        icon: Icons.arrow_upward_rounded,
                        label: 'mp.hub.send',
                        hint: 'mp.hub.sendHint',
                        route: '/pay/send',
                      ),
                      _Action(
                        icon: Icons.qr_code_rounded,
                        label: 'mp.hub.receive',
                        hint: 'mp.hub.receiveHint',
                        route: '/pay/receive',
                      ),
                      _Action(
                        icon: Icons.qr_code_scanner_rounded,
                        label: 'mp.hub.scan',
                        hint: 'mp.hub.scanHint',
                        route: '/pay/scan',
                      ),
                      _Action(
                        icon: Icons.call_received_rounded,
                        label: 'mp.hub.request',
                        hint: 'mp.hub.requestHint',
                        route: '/pay/request',
                      ),
                      _Action(
                        icon: Icons.link_rounded,
                        label: 'mp.hub.links',
                        hint: 'mp.hub.linksHint',
                        route: '/pay/links',
                      ),
                      _Action(
                        icon: Icons.account_balance_rounded,
                        label: 'mp.hub.bank',
                        hint: 'mp.hub.bankHint',
                        route: '/pay/bank',
                      ),
                      _Action(
                        icon: Icons.event_repeat_rounded,
                        label: 'mp.hub.scheduled',
                        hint: 'mp.hub.scheduledHint',
                        route: '/pay/scheduled',
                      ),

                      // --- M04, live since P4.11 (mobile screens 29–33) ------
                      //
                      // Named by `screens/mobile-app.md` §18 in the Pay hub's
                      // own definition: "grid of pay actions (send, request,
                      // bank, bills, top-up, remit, scan, links)".
                      _Action(
                        icon: Icons.receipt_rounded,
                        label: 'mp.hub.bills',
                        hint: 'mp.hub.billsHint',
                        route: '/bills',
                      ),
                      _Action(
                        icon: Icons.phone_android_rounded,
                        label: 'mp.hub.topup',
                        hint: 'mp.hub.topupHint',
                        route: '/topup',
                      ),
                      _Action(
                        icon: Icons.public_rounded,
                        label: 'mp.hub.remit',
                        hint: 'mp.hub.remitHint',
                        route: '/remit',
                      ),

                      _Action(
                        icon: Icons.receipt_long_rounded,
                        label: 'mp.hub.activity',
                        hint: 'mp.hub.activityHint',
                        route: '/activity',
                      ),
                    ],
                  ),

                  const SizedBox(height: 24),

                  // Recents below the grid rather than above it: the grid is
                  // what this screen is *for*, and a list of faces at the top
                  // would push it under the fold on a small phone.
                  recent.when(
                    loading: () => const SizedBox.shrink(),
                    error: (_, __) => const SizedBox.shrink(),
                    data: (people) => people.isEmpty
                        ? const SizedBox.shrink()
                        : _Recents(people: people.take(6).toList()),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// [label] and [hint] are message keys; the tile translates them, so the grid
/// above can stay a `const` list.
class _Action extends ConsumerWidget {
  const _Action({required this.icon, required this.label, required this.hint, required this.route});
  final IconData icon;
  final String label, hint, route;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.65);
    return GlassCard(
      // The whole tile is the target, not just the label — a 2-column grid on a
      // phone gives roughly 160×110 per tile, and anything smaller than the tile
      // is smaller than a thumb.
      onTap: () => context.go(route),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          Icon(icon, size: 24, color: Theme.of(context).colorScheme.primary),
          const SizedBox(height: 10),
          Text(t(label), style: const TextStyle(fontWeight: FontWeight.w600)),
          const SizedBox(height: 2),
          Text(t(hint), style: TextStyle(fontSize: 11, color: muted), maxLines: 1, overflow: TextOverflow.ellipsis),
        ],
      ),
    );
  }
}

// `_ComingSoon` used to live here — three greyed chips under "COMING WITH BILLS
// & REMITTANCE". It is deleted rather than emptied: the features arrived in
// P4.11 and are three tiles up, so keeping a placeholder that renders nothing
// would leave the next reader wondering what it was waiting for.

class _Recents extends ConsumerWidget {
  const _Recents({required this.people});
  final List<Counterparty> people;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.55);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          t('mp.hub.recent'),
          style: TextStyle(fontSize: 10, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted),
        ),
        const SizedBox(height: 10),
        SizedBox(
          height: 92,
          child: ListView.separated(
            scrollDirection: Axis.horizontal,
            itemCount: people.length,
            separatorBuilder: (_, __) => const SizedBox(width: 14),
            itemBuilder: (context, i) {
              final p = people[i];
              // Someone with no @tag cannot be addressed: the send API takes a
              // handle and never a user id. Tapping them opens the picker rather
              // than a send that would 404.
              final target = p.tag == null ? '/pay/send' : '/pay/send?to=@${p.tag}';
              return SizedBox(
                width: 68,
                child: InkWell(
                  onTap: () => context.go(target),
                  borderRadius: BorderRadius.circular(12),
                  child: Column(
                    children: [
                      CircleAvatar(
                        radius: 24,
                        backgroundColor: Theme.of(context).colorScheme.primary.withValues(alpha: 0.12),
                        child: Text(
                          _initials(p.displayName),
                          style: TextStyle(
                            fontWeight: FontWeight.w700,
                            color: Theme.of(context).colorScheme.primary,
                          ),
                        ),
                      ),
                      const SizedBox(height: 6),
                      Text(
                        p.displayName.split(' ').first,
                        style: const TextStyle(fontSize: 11),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ],
                  ),
                ),
              );
            },
          ),
        ),
      ],
    );
  }
}

/// Tolerant of a missing name on purpose: a helper that draws two letters in a
/// circle should never be the reason a screen fails to paint. The web version
/// learned this by white-screening `/send`.
String _initials(String? name) {
  final parts = (name ?? '').trim().split(RegExp(r'\s+')).where((p) => p.isNotEmpty).toList();
  if (parts.isEmpty) return '?';
  return parts.take(2).map((p) => p[0].toUpperCase()).join();
}
