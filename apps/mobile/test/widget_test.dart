import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:finfusion/core/locale_provider.dart';
import 'package:finfusion/features/onboarding/splash_screen.dart';
import 'package:finfusion/features/onboarding/welcome_screen.dart';
import 'package:finfusion/main.dart';

/// The app's boot smoke test.
///
/// ## What this used to assert, and why it was wrong
///
/// It pumped one frame and looked for "Welcome back" — the login screen's
/// heading. That was wrong three times over, and had been red since M02:
///
/// * **Timing.** `SplashScreen` routes from a post-frame callback, after
///   `hydrate()` and a deliberate 700 ms hold. One `pump()` never gets there, so
///   the frame under test is the splash.
/// * **Destination.** With no session *and no deep link*, the splash goes to
///   `/welcome`, not `/login`. Login is for a session that has expired or a link
///   that needs one.
/// * **Environment.** `hydrate()` reads the keychain through a platform plugin
///   that does not exist in a widget test, so the route never happened at all.
///   `flutter_test_config.dart` now backs that channel with a real in-memory
///   map, and `ApiClient.getRefreshToken` no longer lets a storage failure
///   escape — which was a boot hang on a real device, not only in tests.
///
/// Nobody saw any of it because every phase verified this app with
/// `flutter analyze` and `dart run tool/verify_models.dart` — never
/// `flutter test`. A suite that is not run is a suite that is red.
void main() {
  /// A phone-sized surface.
  ///
  /// `flutter_test` defaults to 800×600, which is not a size this app ships at:
  /// it is wider than any phone and 244 px shorter than the shortest one. The
  /// welcome screen's centred column overflows by 109 px there — a finding about
  /// the harness, not about the app, and the kind of false positive that gets a
  /// suite switched off. Sizing to an iPhone 14, as the golden harness already
  /// does, tests the app at a size somebody actually holds.
  void usePhoneSurface(WidgetTester tester) {
    tester.view.physicalSize = const Size(390 * 3, 844 * 3);
    tester.view.devicePixelRatio = 3;
    addTearDown(tester.view.reset);
  }

  /// Boots the app and pumps through the splash to wherever it routes.
  ///
  /// `pumpAndSettle` would hang: the splash's brand glow and `AuroraBackground`
  /// both animate on a loop, so "all animations finished" never arrives.
  Future<void> boot(WidgetTester tester) async {
    await tester.pumpWidget(const ProviderScope(child: FinFusionApp()));
    await tester.pump(); // first frame — the splash
    await tester.pump(const Duration(milliseconds: 900)); // hydrate + the 700 ms hold
    await tester.pump(const Duration(milliseconds: 200));
    // Two more for the route transition. Until it finishes both screens are in
    // the tree — `go_router` keeps the outgoing route mounted while it animates
    // out — so an assertion made here would pass on the screen being left.
    await tester.pump(const Duration(milliseconds: 400));
    await tester.pump(const Duration(milliseconds: 400));
  }

  testWidgets('boots to the splash, then lands on welcome', (tester) async {
    usePhoneSurface(tester);

    await tester.pumpWidget(const ProviderScope(child: FinFusionApp()));
    await tester.pump();
    // Asserted before the wait, so the test can tell "the splash never routed"
    // apart from "the app never started".
    expect(find.byType(SplashScreen), findsOneWidget);

    await tester.pump(const Duration(milliseconds: 900));
    await tester.pump(const Duration(milliseconds: 200));
    await tester.pump(const Duration(milliseconds: 400));
    await tester.pump(const Duration(milliseconds: 400));

    expect(find.byType(WelcomeScreen), findsOneWidget);
    expect(find.byType(SplashScreen), findsNothing);
    expect(find.text('I already have an account'), findsOneWidget);
  });

  testWidgets('nothing overflows on the first screen a new user sees', (tester) async {
    usePhoneSurface(tester);
    await boot(tester);

    // A `RenderFlex` overflow is raised as an exception during layout, so this
    // catches the striped-yellow-bar class of bug that a golden can only catch
    // if somebody looks at the image.
    expect(tester.takeException(), isNull);
  });

  testWidgets('switching to Urdu turns the whole app RTL', (tester) async {
    usePhoneSurface(tester);
    await boot(tester);

    final element = tester.element(find.byType(WelcomeScreen));
    expect(Directionality.of(element), TextDirection.ltr);

    // Through the controller rather than by tapping the toggle: the toggle lives
    // in app bars, and the welcome screen has none. What is under test is that
    // `FinFusionApp` wires `textDirectionProvider` into a `Directionality` above
    // the router — one wire, every screen — not the button that pokes it.
    final container = ProviderScope.containerOf(element);
    await container.read(localeProvider.notifier).set(const Locale('ur'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));

    expect(
      Directionality.of(tester.element(find.byType(WelcomeScreen))),
      TextDirection.rtl,
    );
  });
}
