import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../core/i18n/i18n.dart';
import '../core/providers.dart';
import '../theme/app_theme.dart';

/// Persistent DEMO MODE banner, in the reader's language.
///
/// White on [FF.demo] (#7C3AED) is 5.7:1 — above WCAG AA's 4.5:1 for 11px text —
/// in both themes, since the banner does not change colour with the theme.
class DemoBanner extends ConsumerWidget {
  const DemoBanner({super.key});
  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    return Container(
      width: double.infinity,
      color: FF.demo,
      padding: const EdgeInsets.symmetric(vertical: 5),
      child: Text(
        t('chrome.demoBanner'),
        textAlign: TextAlign.center,
        style: const TextStyle(color: Colors.white, fontSize: 11, fontWeight: FontWeight.w500),
      ),
    );
  }
}

/// Gradient "F" brand tile + optional wordmark.
class BrandMark extends StatelessWidget {
  const BrandMark({super.key, this.showText = true});
  final bool showText;
  @override
  Widget build(BuildContext context) {
    return Row(mainAxisSize: MainAxisSize.min, children: [
      Container(
        width: 40,
        height: 40,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          gradient: FF.brandGradient,
          borderRadius: BorderRadius.circular(FF.radius),
          boxShadow: [BoxShadow(color: FF.darkPrimary.withValues(alpha: 0.35), blurRadius: 16, offset: const Offset(0, 6))],
        ),
        child: const Text('F', style: TextStyle(color: Colors.white, fontSize: 20, fontWeight: FontWeight.w800)),
      ),
      if (showText) ...[
        const SizedBox(width: 10),
        // Flexible, and ellipsised.
        //
        // The wordmark was a bare `Text` inside a `mainAxisSize.min` Row, so it
        // took its natural width no matter what the parent offered. On the
        // welcome screen — the first screen a new user sees — that Row sits in a
        // `Flexible` beside the language and theme controls, and at 390 px it
        // overflowed by 35: a striped yellow bar across the top of the app's
        // front door.
        //
        // Nobody had seen it because `flutter test` was never run and the only
        // golden covers the wallets screen. The fix is the general one rather
        // than a width tweak, so it holds at 320 px and for a longer wordmark in
        // another locale.
        const Flexible(
          child: Text(
            'FinFusion',
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(fontSize: 18, fontWeight: FontWeight.w600),
          ),
        ),
      ],
    ]);
  }
}

/// Light/dark toggle button.
class ThemeToggle extends ConsumerWidget {
  const ThemeToggle({super.key});
  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final mode = ref.watch(themeModeProvider);
    final isDark = mode == ThemeMode.dark ||
        (mode == ThemeMode.system && MediaQuery.platformBrightnessOf(context) == Brightness.dark);
    return IconButton(
      icon: Icon(isDark ? Icons.light_mode_outlined : Icons.dark_mode_outlined),
      tooltip: t('acc.theme.toggle'),
      onPressed: () =>
          ref.read(themeModeProvider.notifier).state = isDark ? ThemeMode.light : ThemeMode.dark,
    );
  }
}

/// Inline error banner.
class ErrorBanner extends StatelessWidget {
  const ErrorBanner(this.message, {super.key});
  final String message;
  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.only(top: 4),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      decoration: BoxDecoration(
        color: FF.danger.withValues(alpha: 0.1),
        borderRadius: BorderRadius.circular(FF.radius),
        border: Border.all(color: FF.danger.withValues(alpha: 0.3)),
      ),
      child: Text(message, style: const TextStyle(color: FF.danger, fontSize: 13)),
    );
  }
}
