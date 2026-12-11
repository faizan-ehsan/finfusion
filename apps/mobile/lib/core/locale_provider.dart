import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

/// App locale + text direction (M02 §2 — RTL throughout).
///
/// Urdu is a first-class language for FinFusion's primary market, so RTL is a
/// layout mode the whole app supports rather than a translation afterthought.
/// The app wraps its router in an explicit [Directionality] driven by this
/// controller. That mirrors padding, alignment, list tiles, app bars and back
/// buttons automatically — which is why the screens use `EdgeInsetsDirectional`
/// and start/end alignment rather than hard-coded left/right.
///
/// An explicit `Directionality` is used rather than `flutter_localizations`
/// because RTL layout is the requirement here; message translation is a
/// separate concern that lands with the localization module.
class LocaleController extends StateNotifier<Locale> {
  LocaleController() : super(const Locale('en')) {
    _restore();
  }

  static const _key = 'ff_locale';
  static const supported = [Locale('en'), Locale('ur')];
  static const _storage = FlutterSecureStorage();

  Future<void> _restore() async {
    try {
      final code = await _storage.read(key: _key);
      if (code == 'ur' || code == 'en') state = Locale(code!);
    } catch (_) {
      // No stored preference (or storage unavailable) — English is the default.
    }
  }

  Future<void> set(Locale locale) async {
    state = locale;
    try {
      await _storage.write(key: _key, value: locale.languageCode);
    } catch (_) {
      /* preference just won't persist */
    }
  }

  Future<void> toggle() =>
      set(state.languageCode == 'en' ? const Locale('ur') : const Locale('en'));

  bool get isRtl => state.languageCode == 'ur';
}

final localeProvider = StateNotifierProvider<LocaleController, Locale>(
  (ref) => LocaleController(),
);

/// Text direction for the current locale.
final textDirectionProvider = Provider<TextDirection>((ref) {
  final locale = ref.watch(localeProvider);
  return locale.languageCode == 'ur' ? TextDirection.rtl : TextDirection.ltr;
});

/// Small EN / اردو switch for app bars.
class LanguageToggle extends ConsumerWidget {
  const LanguageToggle({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final locale = ref.watch(localeProvider);
    final isUrdu = locale.languageCode == 'ur';
    return IconButton(
      tooltip: isUrdu ? 'Switch to English' : 'اردو میں تبدیل کریں',
      onPressed: () => ref.read(localeProvider.notifier).toggle(),
      icon: Text(
        isUrdu ? 'EN' : 'اردو',
        style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w800),
      ),
    );
  }
}
