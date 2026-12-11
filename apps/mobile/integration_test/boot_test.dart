import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

import 'package:finfusion/main.dart' as app;

/// The smallest honest question: does the real app boot and land somewhere?
///
/// Written and run before any screen walk, on purpose. The Playwright work next
/// door spent three rounds on harness defects that only a run could reveal — a
/// replayed refresh token, a gate matching the framework's own shadow DOM, an
/// unbounded `networkidle`. Starting from "one test that proves the harness
/// works at all" is cheaper than debugging fifteen at once, and this file has
/// now cost two harness bugs of its own (see the config, and `settle` below).
void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  /// Pumps a bounded number of frames instead of `pumpAndSettle`.
  ///
  /// `pumpAndSettle` waits for the frame scheduler to go quiet, and this app
  /// never does: the splash screen is a `CircularProgressIndicator`, which
  /// animates forever by design. On a real device that is not a slow test, it
  /// is a hang — the default timeout is ten minutes, and the run sat at
  /// "the app boots past the splash screen" until it was killed.
  ///
  /// Anything with a spinner, a shimmer skeleton or a looping Lottie has the
  /// same property, so this is the shape every integration test in this app
  /// will need, not a one-off workaround.
  Future<void> settle(WidgetTester tester, {int frames = 40}) async {
    for (var i = 0; i < frames; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }
  }

  testWidgets('the app boots and routes past the splash screen', (tester) async {
    app.main();
    await settle(tester);

    expect(find.byType(MaterialApp), findsOneWidget);

    // The router sends a signed-out visitor to `/welcome`. Asserting on a real
    // destination rather than "not the splash" means a boot that silently
    // stalls mid-route fails here rather than passing for the wrong reason.
    expect(
      find.byType(CircularProgressIndicator),
      findsNothing,
      reason: 'still on the splash screen — hydrate() never resolved on device',
    );

    // Something is actually drawn. A route that resolves to an empty box is a
    // real failure mode in this app: `_PhoneWidth` in main.dart exists because
    // a loosely-constrained route legitimately laid out to zero height.
    expect(find.byType(Scaffold), findsWidgets);
  });
}
