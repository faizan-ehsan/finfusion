import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../locale_provider.dart';
import 'en.dart';
import 'ur.dart';

export 'en.dart' show en;
export 'ur.dart' show ur;

/// Message lookup for the mobile app.
///
/// ## Why this arrived at P4.11 and not at P1
///
/// `locale_provider.dart` has said since M02 that "message translation is a
/// separate concern that lands with the localization module", and thirty screens
/// were built on that promise with English inline. This is that module, arriving
/// with the nine M04 screens.
///
/// It does **not** retrofit the thirty. The web app faced the identical choice in
/// P4.10 and took the same half: retrofitting is a large mechanical pass with
/// real regression surface, so the rule is *every new screen uses `t()` from the
/// first line* and the untranslated set shrinks rather than grows. Claiming the
/// app is bilingual today would be false; claiming it can only become more
/// bilingual from here is true, and is what `scripts/scan-untranslated-dart.mjs`
/// enforces.
const Map<String, Map<String, String>> dictionaries = {'en': en, 'ur': ur};

/// Locales laid out right to left — see "Values are isolated" on [translate].
const Set<String> _rtlLocales = {'ur'};

/// Looks a message up and fills its `{{placeholders}}`.
///
/// Top-level and pure, so a formatter or a validator can translate without
/// pretending to be a widget.
///
/// ## What it does when something is missing
///
/// A **missing key** returns the key itself. A screen reading
/// `bill.alreadyPaid` is obviously broken and gets reported on sight; an empty
/// string is the silent-blank failure the notification service actually shipped,
/// where a mistyped key rendered an empty title and delivered successfully.
/// `template-keys.spec.ts` exists because of that, and so does `i18n_test.dart`.
///
/// An **unsupplied variable** leaves `{{amount}}` visible, for the same reason:
/// substituting an empty string gives "Pay  " — which reads as clumsy copy and
/// gets ignored rather than fixed.
///
/// ## Values are isolated in right-to-left locales
///
/// In Urdu every filled-in value is wrapped in FIRST STRONG ISOLATE … POP
/// DIRECTIONAL ISOLATE (U+2068 … U+2069), as Fluent and ICU do. Without it
/// "{{amount}} ادا کریں" with "10.75 USD" lays out as "USD 10.75 ادا کریں": the
/// neutral space between the number and the code takes the paragraph's
/// right-to-left direction and splits one value into two reversed runs.
///
/// Placeholders separated only by spaces — "{{amount}} {{asset}}" — are one value
/// to a reader and are isolated *together*: isolating them one by one leaves the
/// space between two isolates, which are neutral, so the pair still reverses.
///
/// English is left alone — an LTR paragraph does not split an LTR value, and its
/// strings are compared verbatim by tests.
String translate(String locale, String key, [Map<String, Object?>? vars]) {
  // Falls back to English rather than to nothing: a key added in one release and
  // translated in the next should show *words*, in whichever language.
  final message = dictionaries[locale]?[key] ?? en[key] ?? key;
  if (vars == null || vars.isEmpty) return message;

  String fill(String group) => group.replaceAllMapped(RegExp(r'\{\{(\w+)\}\}'), (m) {
        final value = vars[m.group(1)!];
        return value == null ? m.group(0)! : '$value';
      });
  if (!_rtlLocales.contains(locale)) return fill(message);

  // A run of placeholders joined by spaces is one value: isolate the run.
  return message.replaceAllMapped(RegExp(r'\{\{\w+\}\}(?: \{\{\w+\}\})*'), (m) {
    final group = m.group(0)!;
    final filled = fill(group);
    // Nothing supplied: leave the visible {{name}} alone, unwrapped.
    return filled == group ? group : '\u2068$filled\u2069';
  });
}

/// The signature screens hold: `t('bill.pay', {'total': '…'})`.
typedef Translator = String Function(String key, [Map<String, Object?>? vars]);

/// `final t = ref.watch(tProvider);`
///
/// A provider rather than an `InheritedWidget` because the locale already lives
/// in Riverpod: deriving from `localeProvider` means a language toggle rebuilds
/// every screen watching this one, and nothing has to remember to listen twice.
/// The language the app is showing right now, for code with no `ref` — chiefly
/// `apiErrorMessage`, which every screen calls from a `catch`. Kept in step by
/// [tProvider], which every screen watches, so it is never staler than the UI.
String activeLocale = 'en';

final tProvider = Provider<Translator>((ref) {
  final locale = ref.watch(localeProvider).languageCode;
  activeLocale = locale;
  return (String key, [Map<String, Object?>? vars]) => translate(locale, key, vars);
});
