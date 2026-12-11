import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/money_repo.dart';
import '../../theme/app_theme.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';

class WalletsScreen extends ConsumerWidget {
  const WalletsScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final state = ref.watch(walletsProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/home')),
        title: Text(t('mw.title')),
        backgroundColor: Colors.transparent,
        actions: [
          IconButton(
            tooltip: t('mw.refresh'),
            icon: const Icon(Icons.refresh),
            onPressed: () => ref.invalidate(walletsProvider),
          ),
          const LanguageToggle(),
          const ThemeToggle(),
          const SizedBox(width: 8),
        ],
      ),
      body: AuroraBackground(
        intensity: 0.8,
        child: SafeArea(
          child: state.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(child: Text(t('mw.loadFailed'), style: TextStyle(color: muted))),
            data: (s) => _Body(s: s, muted: muted),
          ),
        ),
      ),
    );
  }
}

class _Body extends ConsumerWidget {
  const _Body({required this.s, this.muted});
  final WalletsState s;
  final Color? muted;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    if (s.error != null) {
      return Center(child: Text(s.error!, style: TextStyle(color: muted)));
    }
    final net = s.netWorthUsd == null
        ? '…'
        : '\$${s.netWorthUsd!.toStringAsFixed(2).replaceAllMapped(RegExp(r'\B(?=(\d{3})+(?!\d))'), (m) => ',')}';
    return ListView(padding: const EdgeInsets.fromLTRB(20, 8, 20, 24), children: [
      FadeInColumn(children: [
        Container(
          padding: const EdgeInsets.all(22),
          decoration: BoxDecoration(
            gradient: FF.brandGradient,
            borderRadius: BorderRadius.circular(FF.radiusLg),
            boxShadow: [BoxShadow(color: FF.darkPrimary.withValues(alpha: 0.4), blurRadius: 30, offset: const Offset(0, 14))],
          ),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
              Text(t('mw.netWorth'), style: TextStyle(color: Colors.white.withValues(alpha: 0.8), fontSize: 13)),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                decoration: BoxDecoration(gradient: FF.goldGradient, borderRadius: BorderRadius.circular(999)),
                child: Text(t('mw.sandbox'), style: const TextStyle(color: Color(0xFF1A1206), fontSize: 10, fontWeight: FontWeight.w800, letterSpacing: 0.5)),
              ),
            ]),
            const SizedBox(height: 8),
            Text(net, style: const TextStyle(color: Colors.white, fontSize: 34, fontWeight: FontWeight.w800, letterSpacing: -1)),
            const SizedBox(height: 12),
            GestureDetector(
              onTap: () => context.go('/convert'),
              child: Container(
                padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 9),
                decoration: BoxDecoration(
                  color: Colors.white.withValues(alpha: 0.16),
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(color: Colors.white.withValues(alpha: 0.2)),
                ),
                child: Row(mainAxisSize: MainAxisSize.min, children: [
                  const Icon(Icons.swap_vert, color: Colors.white, size: 16),
                  const SizedBox(width: 6),
                  Text(t('mw.convert'), style: const TextStyle(color: Colors.white, fontSize: 12, fontWeight: FontWeight.w700)),
                ]),
              ),
            ),
          ]),
        ),
        const SizedBox(height: 20),
        Text(t('mw.yours'), style: TextStyle(color: muted, fontSize: 12, fontWeight: FontWeight.w700, letterSpacing: 1.2)),
        const SizedBox(height: 10),
        ...s.wallets.where((w) => w.status != 'closed').map((w) => _WalletTile(w: w, muted: muted)),
        // Closed wallets keep their history and can be reopened from the detail
        // screen, so they stay visible rather than vanishing.
        if (s.wallets.any((w) => w.status == 'closed')) ...[
          const SizedBox(height: 10),
          Text(t('mw.closed'), style: TextStyle(color: muted, fontSize: 12, fontWeight: FontWeight.w700, letterSpacing: 1.2)),
          const SizedBox(height: 10),
          ...s.wallets.where((w) => w.status == 'closed').map(
                (w) => Opacity(opacity: 0.7, child: _WalletTile(w: w, muted: muted)),
              ),
        ],
      ]),
    ]);
  }
}

class _WalletTile extends ConsumerWidget {
  const _WalletTile({required this.w, this.muted});
  final WalletInfo w;
  final Color? muted;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final primary = Theme.of(context).colorScheme.primary;
    final crypto = w.type == 'crypto';
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: GlassCard(
        padding: EdgeInsets.zero,
        child: InkWell(
          borderRadius: BorderRadius.circular(FF.radiusLg),
          onTap: () => context.go('/wallets/${w.asset}'),
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Row(children: [
              Container(
                width: 44,
                height: 44,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: (crypto ? FF.violet : primary).withValues(alpha: 0.12),
                  borderRadius: BorderRadius.circular(12),
                ),
                child: Text(
                  w.symbol.length <= 2 ? w.symbol : w.asset.substring(0, 2),
                  style: TextStyle(color: crypto ? FF.violet : primary, fontWeight: FontWeight.w800),
                ),
              ),
              const SizedBox(width: 14),
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Row(children: [
                    Text(w.asset, style: const TextStyle(fontWeight: FontWeight.w800)),
                    if (w.isPrimary) ...[
                      const SizedBox(width: 4),
                      const Icon(Icons.star, size: 14, color: FF.accent),
                    ],
                  ]),
                  Text(w.name, style: TextStyle(color: muted, fontSize: 12)),
                ]),
              ),
              Column(crossAxisAlignment: CrossAxisAlignment.end, children: [
                Text(w.available, style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
                if (w.held != '0' && double.tryParse(w.held) != 0)
                  Text(t('mw.held', {'amount': w.held}), style: TextStyle(color: muted, fontSize: 11)),
              ]),
            ]),
          ),
        ),
      ),
    );
  }
}
