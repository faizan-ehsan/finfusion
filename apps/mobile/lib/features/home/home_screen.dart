import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../core/i18n/i18n.dart';
import '../../core/money_repo.dart';
import '../../core/providers.dart';
import '../../theme/app_theme.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';

class HomeScreen extends ConsumerStatefulWidget {
  const HomeScreen({super.key});
  @override
  ConsumerState<HomeScreen> createState() => _HomeScreenState();
}

class _HomeScreenState extends ConsumerState<HomeScreen> {
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) async {
      final router = GoRouter.of(context);
      final notifier = ref.read(authControllerProvider.notifier);
      var s = ref.read(authControllerProvider);
      if (!s.hydrated) {
        await notifier.hydrate();
        s = ref.read(authControllerProvider);
      }
      if (!s.authenticated) router.go('/login');
    });
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final primary = Theme.of(context).colorScheme.primary;
    final walletsState = ref.watch(walletsProvider).value;
    final net = walletsState?.netWorthUsd;
    final netLabel = net == null
        ? '…'
        : '\$${net.toStringAsFixed(2).replaceAllMapped(RegExp(r'\B(?=(\d{3})+(?!\d))'), (m) => ',')}';
    final cards = [
      (Icons.account_balance_wallet_outlined, 'Wallets', 'Balances, history & currencies.', () => context.go('/wallets')),
      (Icons.payments_outlined, 'Pay', 'Send, bills, top-up, abroad.', () => context.go('/pay')),
      /*
       * Insights and Savings, added in P4.11 — and the reason they are *here*
       * is worth a line.
       *
       * `screens/mobile-app.md` puts Insights (15) under §B Home & Activity and
       * the savings pockets (41–43) under §E Grow, whose root — screen 40, the
       * Grow hub — is M07 and does not exist yet. So P4.11 built three savings
       * screens whose only intended entry point is two modules away, and they
       * were reachable by nothing at all.
       *
       * Home carries them until the Grow hub lands. That is a deliberate
       * temporary home rather than a permanent decision: when screen 40 arrives
       * it takes the savings entry and this row loses it.
       */
      /*
       * Cards (M05, screen 34).
       *
       * `screens/mobile-app.md` gives cards their own section (§D) with no hub
       * above them, so the card list *is* the entry point and something has to
       * point at it. Home does, for the same reason it carries Savings: a screen
       * nobody can reach is not a screen, and P4.11 shipped nine of those before
       * anyone noticed.
       *
       * Unlike Savings this is not temporary. There is no later hub that takes
       * the cards entry away — a card is a thing you reach for directly.
       */
      (Icons.credit_card_outlined, 'Cards', 'Virtual, single-use and physical.', () => context.go('/cards')),
      /*
       * The customer's side of the merchant suite (M06, P6.11): everything that
       * moved (screen 13), what businesses charge on a schedule, and disputes.
       * In the reader's language, unlike the legacy rows around them.
       */
      (Icons.receipt_long_rounded, t('home.activity'), t('home.activityBody'), () => context.go('/activity')),
      (Icons.autorenew_rounded, t('home.subscriptions'), t('home.subscriptionsBody'), () => context.go('/subscriptions')),
      (Icons.report_gmailerrorred_rounded, t('home.disputes'), t('home.disputesBody'), () => context.go('/disputes')),
      /*
       * M07 (P7.7): screen 40, the Grow hub, has landed — so, as promised
       * above, it takes the savings entry (savings is one of its rows) along
       * with rewards, referrals, the nano-loan and statements. The agent app
       * gets its own row: a shopkeeper opens it every morning.
       */
      (Icons.trending_up_rounded, t('g.home.grow'), t('g.grow.homeBody'), () => context.go('/grow')),
      (Icons.storefront_outlined, t('g.home.tile.agent.title'), t('g.home.tile.agent.desc'), () => context.go('/agent')),
      (Icons.insights_outlined, 'Insights', 'Where your money goes, and budgets.', () => context.go('/insights')),
      (Icons.swap_vert, 'Convert', 'FX with 30-second locked rates.', () => context.go('/convert')),
      (Icons.verified_outlined, 'Verify your identity', 'Unlock higher limits with KYC.', () => context.go('/kyc/document')),
      (Icons.shield_outlined, 'Security', 'Passwords, passkeys, 2FA.', () => context.go('/settings/security')),
      (Icons.fingerprint, 'Biometric unlock', 'Fast sign-in with Face ID / fingerprint.', () => context.go('/biometric')),
      (Icons.person_outline, 'Profile', 'Your name, @tag and details.', () => context.go('/profile')),
    ];
    return Scaffold(
      body: AuroraBackground(
        intensity: 0.8,
        child: SafeArea(
          child: Column(children: [
            const DemoBanner(),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
              child: Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
                const BrandMark(),
                Row(children: [
                  // The notifications inbox (screen 16, P5.11). A bell is where
                  // people look for it; nothing reached it before.
                  IconButton(
                    key: const Key('home-notifications'),
                    icon: const Icon(Icons.notifications_none_rounded),
                    tooltip: t('acc.home.notifications'),
                    onPressed: () => context.go('/notifications'),
                  ),
                  const ThemeToggle(),
                  // The Menu tab root (mobile #89): profile, every settings
                  // screen and sign-out. It replaced a bare log-out button that
                  // was the only account control here (Phase 0–7 audit).
                  IconButton(
                    key: const Key('home-menu'),
                    icon: const Icon(Icons.menu_rounded),
                    tooltip: t('acc.menu.title'),
                    onPressed: () => context.go('/menu'),
                  ),
                ]),
              ]),
            ),
            Expanded(
              child: ListView(padding: const EdgeInsets.fromLTRB(20, 8, 20, 24), children: [
                FadeInColumn(children: [
                  GradientTitle(t('acc.home.welcome'), fontSize: 28),
                  const SizedBox(height: 6),
                  Text(t('acc.home.ready'),
                      style: TextStyle(color: muted, height: 1.5)),
                  const SizedBox(height: 20),
                  // Balance hero card
                  Container(
                    padding: const EdgeInsets.all(22),
                    decoration: BoxDecoration(
                      gradient: FF.brandGradient,
                      borderRadius: BorderRadius.circular(FF.radiusLg),
                      boxShadow: [BoxShadow(color: FF.darkPrimary.withValues(alpha: 0.4), blurRadius: 30, offset: const Offset(0, 14))],
                    ),
                    child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
                        Text(t('acc.home.balance'), style: TextStyle(color: Colors.white.withValues(alpha: 0.8), fontSize: 13)),
                        Container(
                          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                          decoration: BoxDecoration(gradient: FF.goldGradient, borderRadius: BorderRadius.circular(999)),
                          child: Text(t('acc.home.sandbox'), style: const TextStyle(color: Color(0xFF1A1206), fontSize: 10, fontWeight: FontWeight.w800, letterSpacing: 0.5)),
                        ),
                      ]),
                      const SizedBox(height: 8),
                      Text(netLabel,
                          style: const TextStyle(color: Colors.white, fontSize: 34, fontWeight: FontWeight.w800, letterSpacing: -1)),
                      const SizedBox(height: 14),
                      Row(children: [
                        _QuickAction(icon: Icons.account_balance_wallet_outlined, label: t('acc.home.wallets'), onTap: () => context.go('/wallets')),
                        const SizedBox(width: 10),
                        _QuickAction(icon: Icons.payments_outlined, label: t('acc.home.pay'), onTap: () => context.go('/pay')),
                        const SizedBox(width: 10),
                        // Screen 12 is specified to carry an "insights snapshot".
                        // A quick action into the real screen is the honest
                        // version of that until the snapshot itself is built.
                        _QuickAction(icon: Icons.insights_outlined, label: t('acc.home.insights'), onTap: () => context.go('/insights')),
                      ]),
                    ]),
                  ),
                  const SizedBox(height: 22),
                  Text(t('acc.home.getStarted'), style: TextStyle(color: muted, fontSize: 12, fontWeight: FontWeight.w700, letterSpacing: 1.2)),
                  const SizedBox(height: 10),
                  ...cards.map((c) => Padding(
                        padding: const EdgeInsets.only(bottom: 12),
                        child: _ActionCard(icon: c.$1, title: c.$2, desc: c.$3, onTap: c.$4, primary: primary, muted: muted),
                      )),
                ]),
              ]),
            ),
          ]),
        ),
      ),
    );
  }
}

class _QuickAction extends StatelessWidget {
  const _QuickAction({required this.icon, required this.label, this.onTap});
  final IconData icon;
  final String label;
  final VoidCallback? onTap;
  @override
  Widget build(BuildContext context) {
    return Expanded(
      child: GestureDetector(
        onTap: onTap,
        child: Container(
        padding: const EdgeInsets.symmetric(vertical: 10),
        decoration: BoxDecoration(
          color: Colors.white.withValues(alpha: 0.16),
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: Colors.white.withValues(alpha: 0.2)),
        ),
        child: Column(children: [
          Icon(icon, color: Colors.white, size: 20),
          const SizedBox(height: 4),
          Text(label, style: const TextStyle(color: Colors.white, fontSize: 11, fontWeight: FontWeight.w600)),
        ]),
        ),
      ),
    );
  }
}

class _ActionCard extends StatelessWidget {
  const _ActionCard({required this.icon, required this.title, required this.desc, required this.onTap, required this.primary, this.muted});
  final IconData icon;
  final String title, desc;
  final VoidCallback onTap;
  final Color primary;
  final Color? muted;
  @override
  Widget build(BuildContext context) {
    return GlassCard(
      padding: EdgeInsets.zero,
      child: InkWell(
        borderRadius: BorderRadius.circular(FF.radiusLg),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Row(children: [
            Container(
              width: 44,
              height: 44,
              decoration: BoxDecoration(color: primary.withValues(alpha: 0.12), borderRadius: BorderRadius.circular(12)),
              child: Icon(icon, color: primary),
            ),
            const SizedBox(width: 14),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(title, style: const TextStyle(fontWeight: FontWeight.w700)),
                const SizedBox(height: 2),
                Text(desc, style: TextStyle(color: muted, fontSize: 13)),
              ]),
            ),
            const Icon(Icons.chevron_right, size: 20),
          ]),
        ),
      ),
    );
  }
}
