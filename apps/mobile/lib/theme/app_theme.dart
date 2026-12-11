import 'package:flutter/material.dart';
import 'package:google_fonts/google_fonts.dart';

/// FinFusion design tokens → Flutter themes (light + dark). Values mirror
/// packages/ui/tokens.json so web and mobile look identical.
/// Direction: Trust & Authority — indigo→violet brand + gold premium accent.
class FF {
  // Light
  static const lightBg = Color(0xFFFFFFFF);
  static const lightSurface = Color(0xFFF7F9FC);
  static const lightSurface2 = Color(0xFFEEF2F9);
  static const lightBorder = Color(0xFFE3E8F0);
  static const lightText = Color(0xFF0A0E1A);
  static const lightMuted = Color(0xFF5A6478);
  static const lightPrimary = Color(0xFF4F46E5);

  // Dark
  static const darkBg = Color(0xFF080B14);
  static const darkSurface = Color(0xFF111726);
  static const darkSurface2 = Color(0xFF1A2234);
  static const darkBorder = Color(0xFF263047);
  static const darkText = Color(0xFFEAF0FB);
  static const darkMuted = Color(0xFF97A3BA);
  static const darkPrimary = Color(0xFF6366F1);

  // Brand accents (shared)
  static const accent = Color(0xFFF59E0B); // gold — premium / verified
  static const accentFg = Color(0xFF1A1206);
  static const violet = Color(0xFF7C3AED); // tech / Web3

  static const success = Color(0xFF0E9F6E);
  static const danger = Color(0xFFE02424);
  static const demo = Color(0xFF7C3AED);

  static const radius = 12.0;
  static const radiusLg = 18.0;

  /// Indigo → violet brand gradient (buttons, hero, brand mark).
  static const brandGradient = LinearGradient(
    begin: Alignment.topLeft,
    end: Alignment.bottomRight,
    colors: [Color(0xFF6366F1), Color(0xFFA855F7)],
  );

  /// Gold premium gradient (badges, highlights).
  static const goldGradient = LinearGradient(
    begin: Alignment.topLeft,
    end: Alignment.bottomRight,
    colors: [Color(0xFFF59E0B), Color(0xFFFBBF24)],
  );
}

/// Whether to resolve the brand face through `google_fonts`.
///
/// ## Why this exists instead of a `try`/`catch`
///
/// This function used to wrap `GoogleFonts.plusJakartaSansTextTheme()` in a
/// `try`/`catch` with a comment promising that a font failure would "never be
/// fatal". **The catch could never fire.** `plusJakartaSansTextTheme` returns
/// immediately; the fetch happens later, asynchronously, inside the text
/// styles it produced. So the error arrived long after the `try` block had
/// exited, escaped as an unhandled async error, and failed every golden test in
/// the suite — while the comment above it said the case was handled.
///
/// A stale comment claiming a fix that does not work is the same fault as a
/// stale entry in `known-gaps.md`, so the comment is gone and the mechanism is
/// real: `flutter_test_config.dart` sets this to false, and the tests render in
/// the platform face deterministically, with no network and no async error.
///
/// The shipped app leaves it true. On a device the fetch failing is genuinely
/// cosmetic — Flutter logs it and the platform face is used — which is what the
/// original comment described and what is now actually true.
bool useBrandFont = true;

TextTheme _text(Brightness b, Color text) {
  final platform = (b == Brightness.dark ? ThemeData.dark() : ThemeData.light()).textTheme;
  final branded = useBrandFont ? GoogleFonts.plusJakartaSansTextTheme(platform) : platform;
  final base = branded.apply(bodyColor: text, displayColor: text);
  return base.copyWith(
    displayLarge: base.displayLarge?.copyWith(fontWeight: FontWeight.w800, letterSpacing: -0.5),
    displayMedium: base.displayMedium?.copyWith(fontWeight: FontWeight.w800, letterSpacing: -0.5),
    headlineMedium: base.headlineMedium?.copyWith(fontWeight: FontWeight.w700, letterSpacing: -0.4),
    headlineSmall: base.headlineSmall?.copyWith(fontWeight: FontWeight.w700, letterSpacing: -0.4),
    titleLarge: base.titleLarge?.copyWith(fontWeight: FontWeight.w700, letterSpacing: -0.3),
  );
}

ThemeData _base(
  Brightness b, {
  required Color bg,
  required Color surface,
  required Color primary,
  required Color text,
  required Color muted,
  required Color border,
}) {
  final scheme = ColorScheme.fromSeed(
    seedColor: primary,
    brightness: b,
    primary: primary,
    surface: surface,
  );
  return ThemeData(
    useMaterial3: true,
    brightness: b,
    scaffoldBackgroundColor: bg,
    colorScheme: scheme.copyWith(surface: surface, onSurface: text, secondary: FF.violet),
    textTheme: _text(b, text),
    inputDecorationTheme: InputDecorationTheme(
      filled: true,
      fillColor: b == Brightness.dark ? bg : surface,
      hintStyle: TextStyle(color: muted),
      contentPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 18),
      border: OutlineInputBorder(borderRadius: BorderRadius.circular(FF.radius), borderSide: BorderSide(color: border)),
      enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(FF.radius), borderSide: BorderSide(color: border)),
      focusedBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(FF.radius), borderSide: BorderSide(color: primary, width: 2)),
    ),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(
        minimumSize: const Size.fromHeight(54),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(FF.radius)),
        textStyle: const TextStyle(fontWeight: FontWeight.w700, fontSize: 16),
      ),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(
        minimumSize: const Size.fromHeight(54),
        side: BorderSide(color: border),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(FF.radius)),
        textStyle: const TextStyle(fontWeight: FontWeight.w600, fontSize: 16),
      ),
    ),
    dividerColor: border,
  );
}

ThemeData buildLightTheme() => _base(Brightness.light,
    bg: FF.lightBg, surface: FF.lightSurface, primary: FF.lightPrimary, text: FF.lightText, muted: FF.lightMuted, border: FF.lightBorder);

ThemeData buildDarkTheme() => _base(Brightness.dark,
    bg: FF.darkBg, surface: FF.darkSurface, primary: FF.darkPrimary, text: FF.darkText, muted: FF.darkMuted, border: FF.darkBorder);
