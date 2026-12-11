import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/account_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/providers.dart';
import 'settings_widgets.dart';

/// The version shown on this screen. Kept beside `pubspec.yaml`'s `version:`
/// by hand — there is no package_info plugin in this build to read it.
const kAppVersion = '0.1.0';

const _currencies = ['PKR', 'USD', 'EUR', 'GBP', 'AED', 'SAR'];

/// Mobile #96 — app settings: theme, language (and so RTL), display currency,
/// app lock, clearing cached images, and the version.
class AppSettingsScreen extends ConsumerStatefulWidget {
  const AppSettingsScreen({super.key});
  @override
  ConsumerState<AppSettingsScreen> createState() => _AppSettingsScreenState();
}

class _AppSettingsScreenState extends ConsumerState<AppSettingsScreen> {
  String? _profileId;
  String _currency = 'PKR';
  String? _note;

  @override
  void initState() {
    super.initState();
    ref.read(accountRepoProvider).profiles().then((r) {
      final list = ((r['data'] as List?) ?? []).cast<Map>();
      final personal = list.where((p) => p['type'] == 'personal').firstOrNull ?? (list.isEmpty ? null : list.first);
      if (mounted && personal != null) {
        setState(() {
          _profileId = personal['id'] as String?;
          _currency = (personal['primaryCurrency'] as String?) ?? 'PKR';
        });
      }
    }).catchError((Object _) {});
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final mode = ref.watch(themeModeProvider);
    final locale = ref.watch(localeProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return SettingsScaffold(
      title: t('acc.app.title'),
      children: [
        SettingsSection(
          icon: Icons.palette_outlined,
          title: t('acc.app.theme'),
          child: SegmentedButton<ThemeMode>(
            segments: [
              ButtonSegment(value: ThemeMode.system, label: Text(t('acc.app.themeSystem'))),
              ButtonSegment(value: ThemeMode.light, label: Text(t('acc.app.themeLight'))),
              ButtonSegment(value: ThemeMode.dark, label: Text(t('acc.app.themeDark'))),
            ],
            selected: {mode},
            onSelectionChanged: (s) => ref.read(themeModeProvider.notifier).state = s.first,
          ),
        ),
        SettingsSection(
          icon: Icons.translate,
          title: t('acc.app.language'),
          // The names stay in their own script, so a person who cannot read
          // the current language can still find theirs.
          child: SegmentedButton<String>(
            segments: const [
              ButtonSegment(value: 'en', label: Text('English')),
              ButtonSegment(value: 'ur', label: Text('اردو')),
            ],
            selected: {locale.languageCode},
            onSelectionChanged: (s) async {
              await ref.read(localeProvider.notifier).set(Locale(s.first));
              if (_profileId != null) {
                await ref.read(accountRepoProvider).updateProfile(_profileId!, {'locale': s.first}).catchError((Object _) {});
              }
            },
          ),
        ),
        SettingsSection(
          icon: Icons.currency_exchange,
          title: t('acc.app.currency'),
          subtitle: t('acc.app.currencyBody'),
          child: DropdownButton<String>(
            value: _currencies.contains(_currency) ? _currency : 'PKR',
            isExpanded: true,
            onChanged: _profileId == null
                ? null
                : (c) async {
                    if (c == null) return;
                    setState(() => _currency = c);
                    try {
                      await ref.read(accountRepoProvider).updateProfile(_profileId!, {'primaryCurrency': c});
                    } catch (_) {
                      if (mounted) setState(() => _note = t('acc.sec.failed'));
                    }
                  },
            items: [for (final c in _currencies) DropdownMenuItem(value: c, child: Text(c))],
          ),
        ),
        SettingsSection(
          icon: Icons.fingerprint,
          title: t('acc.app.lock'),
          subtitle: t('acc.app.lockBody'),
          child: Align(
            alignment: AlignmentDirectional.centerStart,
            child: OutlinedButton(onPressed: () => context.go('/biometric'), child: Text(t('acc.sec.setUp'))),
          ),
        ),
        SettingsSection(
          icon: Icons.cleaning_services_outlined,
          title: t('acc.app.cache'),
          subtitle: t('acc.app.cacheBody'),
          child: Align(
            alignment: AlignmentDirectional.centerStart,
            child: OutlinedButton(
              onPressed: () {
                PaintingBinding.instance.imageCache
                  ..clear()
                  ..clearLiveImages();
                setState(() => _note = t('acc.app.cleared'));
              },
              child: Text(t('acc.app.cache')),
            ),
          ),
        ),
        if (_note != null) Text(_note!, style: TextStyle(color: muted)),
        const SizedBox(height: 12),
        Center(child: Text(t('acc.app.version', {'version': kAppVersion}), style: TextStyle(color: muted, fontSize: 12))),
      ],
    );
  }
}
