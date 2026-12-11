import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'core/providers.dart';
import 'core/locale_provider.dart';
import 'router.dart';
import 'live_notifications.dart';
import 'theme/app_theme.dart';

void main() {
  runApp(const ProviderScope(child: FinFusionApp()));
}

class FinFusionApp extends ConsumerWidget {
  const FinFusionApp({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final mode = ref.watch(themeModeProvider);
    final router = ref.watch(routerProvider);
    final locale = ref.watch(localeProvider);
    final dir = ref.watch(textDirectionProvider);

    // One notification socket for the signed-in app (P5.11): opened when a
    // session exists, closed when it ends. See `live_notifications.dart`.
    ref.listen<AuthState>(authControllerProvider, (prev, next) {
      final live = ref.read(liveNotificationsProvider);
      if (next.authenticated && prev?.authenticated != true) {
        live.connect();
      } else if (!next.authenticated && prev?.authenticated == true) {
        live.disconnect();
      }
    });

    return MaterialApp.router(
      scaffoldMessengerKey: rootMessengerKey,
      title: 'FinFusion',
      debugShowCheckedModeBanner: false,
      theme: buildLightTheme(),
      darkTheme: buildDarkTheme(),
      themeMode: mode,
      locale: locale,
      supportedLocales: LocaleController.supported,
      // Declaring `ur` in `supportedLocales` without these was a promise the app
      // could not keep. `MaterialApp` only ever supplies English strings on its
      // own, so in Urdu `MaterialLocalizations.of(context)` returned null and
      // every widget that reads one threw: the back button vanished from all 25
      // screens, and the date and time pickers on `/pay/scheduled/new` would
      // have taken the whole form down with them.
      //
      // In release the failure is invisible — Flutter draws a blank grey box —
      // which is why this survived a dark-mode pass and was only found by
      // switching the language and looking at the result.
      localizationsDelegates: const [
        GlobalMaterialLocalizations.delegate,
        GlobalWidgetsLocalizations.delegate,
        GlobalCupertinoLocalizations.delegate,
      ],
      routerConfig: router,
      // RTL (M02 §2). Applied above every route so padding, alignment, app bars
      // and back buttons mirror without each screen doing anything.
      builder: (context, child) => Directionality(
        textDirection: dir,
        child: _PhoneWidth(child: child ?? const SizedBox.shrink()),
      ),
    );
  }
}

/// Keeps the app phone-shaped when the window is wider than a phone.
///
/// This is a mobile app, and the Flutter *web* build is how it gets reviewed —
/// so on a desktop browser it renders into whatever width the window happens to
/// be. Unconstrained, the Pay hub's two-column grid produced tiles roughly
/// 780×580: an icon and two words marooned in the corner of an enormous card.
/// Every list row had the same problem more quietly, with the amount a hand-span
/// from the name it belongs to.
///
/// 480 is the constraint rather than something larger because the layouts are
/// designed for a phone and stretching them is not the same as adapting them.
/// A tablet layout is a real piece of design work, not a wider column, and
/// pretending otherwise produces exactly the screen above.
///
/// Below 480 this is a no-op, so nothing changes on an actual device.
class _PhoneWidth extends StatelessWidget {
  const _PhoneWidth({required this.child});
  final Widget child;

  @override
  Widget build(BuildContext context) {
    if (MediaQuery.sizeOf(context).width <= 480) return child;
    return ColoredBox(
      // The letterbox picks up the page background rather than staying white,
      // so a dark-mode review does not sit in a bright frame.
      color: Theme.of(context).colorScheme.surface,
      child: Center(
        child: ClipRect(
          // `height: double.infinity` matters as much as the width.
          //
          // `Center` hands down *loose* constraints, so without it the route
          // below is free to size itself vertically, and a screen whose body
          // has not laid out yet can legitimately resolve to zero height —
          // built, correct, and painting nothing. Tightening the height to the
          // viewport makes the route fill the frame the way it does on a real
          // device, where no such wrapper exists at all.
          child: SizedBox(width: 430, height: double.infinity, child: child),
        ),
      ),
    );
  }
}
