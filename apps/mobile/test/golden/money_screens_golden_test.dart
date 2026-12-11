import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'package:finfusion/core/money_repo.dart';
import 'package:finfusion/theme/app_theme.dart';
import 'package:finfusion/features/wallets/wallets_screen.dart';

/// Golden tests for the Money Core screens (doc 14 §5 clause 2).
///
/// Every screen must look correct in **both light and dark**, so each case is
/// rendered twice against its own baseline. These catch the class of regression
/// unit tests never do: a token change that makes text invisible on one theme,
/// or a layout that overflows at a small width.
///
/// Regenerate baselines deliberately with:
///   flutter test --update-goldens test/golden
void main() {
  /// Renders a widget inside the real app theme, with providers overridden so
  /// the screen shows deterministic data instead of hitting the network.
  Widget harness({
    required Widget child,
    required ThemeMode mode,
    required List<Override> overrides,
    Size size = const Size(390, 844), // iPhone 14 logical size
  }) {
    return ProviderScope(
      overrides: overrides,
      child: MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: buildLightTheme(),
        darkTheme: buildDarkTheme(),
        themeMode: mode,
        home: MediaQuery(
          // `disableAnimations: true` is what makes these goldens possible at
          // all: AuroraBackground loops forever, so with motion enabled the
          // frame never settles and there is no stable image to compare.
          // It also means every golden doubles as a reduced-motion check.
          data: MediaQueryData(size: size, disableAnimations: true),
          child: child,
        ),
      ),
    );
  }

  /// Settles a screen that contains continuous animation.
  ///
  /// `pumpAndSettle` waits for *all* animations to stop and therefore times out
  /// on a looping one. Pumping fixed frames reaches a deterministic state.
  Future<void> settle(WidgetTester tester) async {
    await tester.pump(); // build
    await tester.pump(const Duration(milliseconds: 400)); // entrance animations
    await tester.pump(const Duration(milliseconds: 400));
  }

  WalletInfo wallet(String asset, String available, {bool primary = false, int scale = 2}) =>
      WalletInfo(
        asset: asset,
        name: asset,
        symbol: asset.substring(0, 1),
        type: asset == 'BTC' ? 'crypto' : 'fiat',
        scale: scale,
        available: available,
        held: '0',
        pending: '0',
        isPrimary: primary,
        status: 'open',
      );

  final loaded = WalletsState(
    wallets: [
      wallet('USD', '10000.00', primary: true),
      wallet('PKR', '2500000.00'),
      wallet('BTC', '0.50000000', scale: 8),
    ],
    netWorthUsd: 43500.00,
  );

  /// Runs one golden in both themes so a token regression can't hide in one.
  Future<void> goldenBothThemes(
    WidgetTester tester, {
    required String name,
    required Widget child,
    required List<Override> overrides,
  }) async {
    for (final entry in {'light': ThemeMode.light, 'dark': ThemeMode.dark}.entries) {
      await tester.pumpWidget(harness(child: child, mode: entry.value, overrides: overrides));
      await settle(tester);
      await expectLater(
        find.byType(MaterialApp),
        matchesGoldenFile('goldens/${name}_${entry.key}.png'),
      );
    }
  }

  testWidgets('wallets screen renders in light and dark', (tester) async {
    await goldenBothThemes(
      tester,
      name: 'wallets',
      child: const WalletsScreen(),
      overrides: [walletsProvider.overrideWith((ref) async => loaded)],
    );
  });

  testWidgets('wallets empty state renders in light and dark', (tester) async {
    await goldenBothThemes(
      tester,
      name: 'wallets_empty',
      child: const WalletsScreen(),
      overrides: [
        walletsProvider.overrideWith((ref) async => const WalletsState(wallets: [], netWorthUsd: 0)),
      ],
    );
  });

  testWidgets('wallets error state renders in light and dark', (tester) async {
    await goldenBothThemes(
      tester,
      name: 'wallets_error',
      child: const WalletsScreen(),
      overrides: [
        walletsProvider.overrideWith(
          (ref) async => const WalletsState(error: 'Could not load wallets.'),
        ),
      ],
    );
  });

  testWidgets('wallets screen mirrors correctly in RTL', (tester) async {
    // RTL is a layout mode, not a translation concern — the golden proves the
    // whole screen mirrors, not just that text direction flipped.
    await tester.pumpWidget(
      ProviderScope(
        overrides: [walletsProvider.overrideWith((ref) async => loaded)],
        child: MaterialApp(
          debugShowCheckedModeBanner: false,
          theme: buildLightTheme(),
          home: const Directionality(
            textDirection: TextDirection.rtl,
            child: WalletsScreen(),
          ),
        ),
      ),
    );
    await settle(tester);
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/wallets_rtl.png'));
  });

  testWidgets('wallets screen does not overflow at 320px wide', (tester) async {
    // The design standard requires 320px→ultrawide; 320 is where overflow bites.
    await tester.pumpWidget(
      harness(
        child: const WalletsScreen(),
        mode: ThemeMode.light,
        overrides: [walletsProvider.overrideWith((ref) async => loaded)],
        size: const Size(320, 640),
      ),
    );
    await settle(tester);
    // A RenderFlex overflow raises during pump; assert none did.
    expect(tester.takeException(), isNull);
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/wallets_320.png'));
  });
}
