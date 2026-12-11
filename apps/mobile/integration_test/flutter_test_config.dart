import 'dart:async';

import 'package:google_fonts/google_fonts.dart';

import 'package:finfusion/theme/app_theme.dart' show useBrandFont;

/// Picked up automatically for everything in `integration_test/`.
///
/// Deliberately a separate file from `test/flutter_test_config.dart`, and
/// deliberately much smaller.
///
/// ## No binding initialisation here
///
/// The first version called `TestWidgetsFlutterBinding.ensureInitialized()`,
/// copied from the unit config. On a real device that fails before a single
/// test runs:
///
///   Failed assertion: '_debugInitializedType == null':
///   Binding is already initialized to LiveTestWidgetsFlutterBinding
///
/// `integration_test` installs `IntegrationTestWidgetsFlutterBinding` — a live
/// binding — from the test's own `main()`, and a binding can only be
/// initialised once. `boot_test.dart` already calls
/// `IntegrationTestWidgetsFlutterBinding.ensureInitialized()`, which is the
/// correct one and the only one needed.
///
/// ## No keychain mock either
///
/// The unit config mocks `flutter_secure_storage` because a widget test has no
/// platform behind the plugin. An integration test runs on a device that has
/// one, so the real plugin works — and mocking it would replace the thing most
/// worth exercising here with a `Map`.
///
/// What is left is the one thing that is still wrong on a device: resolving the
/// brand face fetches from fonts.gstatic.com, which makes a test depend on the
/// network for nothing.
Future<void> testExecutable(FutureOr<void> Function() testMain) async {
  useBrandFont = false;
  GoogleFonts.config.allowRuntimeFetching = false;
  await testMain();
}
