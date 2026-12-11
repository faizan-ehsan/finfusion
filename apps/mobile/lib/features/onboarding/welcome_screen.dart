import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../theme/app_theme.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';

class WelcomeScreen extends ConsumerStatefulWidget {
  const WelcomeScreen({super.key});
  @override
  ConsumerState<WelcomeScreen> createState() => _WelcomeScreenState();
}

class _WelcomeScreenState extends ConsumerState<WelcomeScreen> {
  final _pager = PageController();
  int _page = 0;

  static const _slides = [
    (Icons.account_balance_wallet_outlined, 'acc.wl.s1', 'acc.wl.s1b'),
    (Icons.currency_exchange_outlined, 'acc.wl.s2', 'acc.wl.s2b'),
    (Icons.auto_awesome_outlined, 'acc.wl.s3', 'acc.wl.s3b'),
  ];

  @override
  void dispose() {
    _pager.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final primary = Theme.of(context).colorScheme.primary;
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final locale = ref.watch(localeProvider);
    return Scaffold(
      body: AuroraBackground(
        child: SafeArea(
          child: Column(children: [
            const DemoBanner(),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
              child: Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
                const Flexible(child: BrandMark()),
                Flexible(
                  child: FittedBox(
                    fit: BoxFit.scaleDown,
                    child: Row(children: [
                      _LangPill(label: 'EN', active: locale.languageCode == 'en', onTap: () => ref.read(localeProvider.notifier).set(const Locale('en'))),
                      const SizedBox(width: 6),
                      _LangPill(label: 'اردو', active: locale.languageCode == 'ur', onTap: () => ref.read(localeProvider.notifier).set(const Locale('ur'))),
                      const ThemeToggle(),
                    ]),
                  ),
                ),
              ]),
            ),
            const SizedBox(height: 8),
            const Center(
              child: Padding(
                padding: EdgeInsets.symmetric(horizontal: 24),
                child: FittedBox(fit: BoxFit.scaleDown, child: BrandCardMockup(width: 280)),
              ),
            ),
            Expanded(
              child: PageView.builder(
                controller: _pager,
                onPageChanged: (i) => setState(() => _page = i),
                itemCount: _slides.length,
                itemBuilder: (c, i) {
                  final s = _slides[i];
                  return Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 32),
                    child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
                      Container(
                        width: 72,
                        height: 72,
                        decoration: BoxDecoration(
                          gradient: LinearGradient(colors: [primary.withValues(alpha: 0.18), FF.violet.withValues(alpha: 0.12)]),
                          borderRadius: BorderRadius.circular(22),
                        ),
                        child: Icon(s.$1, size: 34, color: primary),
                      ),
                      const SizedBox(height: 22),
                      Text(t(s.$2), textAlign: TextAlign.center, style: const TextStyle(fontSize: 24, fontWeight: FontWeight.w800, letterSpacing: -0.5)),
                      const SizedBox(height: 10),
                      Text(t(s.$3), textAlign: TextAlign.center, style: TextStyle(color: muted, fontSize: 15, height: 1.5)),
                    ]),
                  );
                },
              ),
            ),
            Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: List.generate(_slides.length, (i) {
                final active = i == _page;
                return AnimatedContainer(
                  duration: const Duration(milliseconds: 250),
                  margin: const EdgeInsets.symmetric(horizontal: 3),
                  height: 8,
                  width: active ? 22 : 8,
                  decoration: BoxDecoration(color: active ? primary : Theme.of(context).dividerColor, borderRadius: BorderRadius.circular(4)),
                );
              }),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(24, 20, 24, 24),
              child: Column(children: [
                GradientButton(label: t('acc.wl.create'), onPressed: () => context.go('/signup')),
                const SizedBox(height: 8),
                TextButton(
                  onPressed: () => context.go('/login'),
                  child: Text(t('acc.wl.have'), style: TextStyle(color: primary, fontWeight: FontWeight.w700)),
                ),
              ]),
            ),
          ]),
        ),
      ),
    );
  }
}

class _LangPill extends StatelessWidget {
  const _LangPill({required this.label, required this.active, required this.onTap});
  final String label;
  final bool active;
  final VoidCallback onTap;
  @override
  Widget build(BuildContext context) {
    final primary = Theme.of(context).colorScheme.primary;
    return GestureDetector(
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
        decoration: BoxDecoration(
          color: active ? primary.withValues(alpha: 0.12) : Colors.transparent,
          borderRadius: BorderRadius.circular(999),
          border: Border.all(color: active ? primary : Theme.of(context).dividerColor),
        ),
        child: Text(label, style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: active ? primary : Theme.of(context).textTheme.bodyMedium?.color)),
      ),
    );
  }
}
