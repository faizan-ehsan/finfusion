import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/account_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../core/providers.dart';
import '../../theme/app_theme.dart';
import '../../widgets/ui_kit.dart';
import 'settings_widgets.dart';

/// Mobile #89 — Menu: the profile summary, every account section, the DEMO
/// badge, and the theme and language switches (in the app bar). Opened from
/// the home screen's app bar.
class MenuScreen extends ConsumerStatefulWidget {
  const MenuScreen({super.key});
  @override
  ConsumerState<MenuScreen> createState() => _MenuScreenState();
}

class _MenuScreenState extends ConsumerState<MenuScreen> {
  String? _name;
  String? _tag;

  @override
  void initState() {
    super.initState();
    ref.read(accountRepoProvider).profiles().then((r) {
      final list = ((r['data'] as List?) ?? []).cast<Map>();
      final personal = list.firstWhere((p) => p['type'] == 'personal', orElse: () => list.isEmpty ? {} : list.first);
      if (mounted) {
        setState(() {
          _name = personal['displayName'] as String?;
          _tag = r['tag'] as String?;
        });
      }
    }).catchError((Object _) {});
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final items = <(IconData, String, String, String)>[
      (Icons.person_outline, t('acc.menu.profile'), t('acc.menu.profileBody'), '/profile'),
      (Icons.storefront_outlined, t('acc.menu.business'), t('acc.menu.businessBody'), '/settings/business'),
      (Icons.shield_outlined, t('acc.menu.security'), t('acc.menu.securityBody'), '/settings/security'),
      (Icons.devices_other_outlined, t('acc.menu.devices'), t('acc.menu.devicesBody'), '/settings/devices'),
      (Icons.notifications_active_outlined, t('acc.menu.notifications'), t('acc.menu.notificationsBody'), '/settings/notifications'),
      (Icons.verified_outlined, t('acc.menu.verification'), t('acc.menu.verificationBody'), '/settings/verification'),
      (Icons.tune, t('acc.menu.app'), t('acc.menu.appBody'), '/settings/app'),
    ];
    return SettingsScaffold(
      title: t('acc.menu.title'),
      back: '/home',
      children: [
        GlassCard(
          onTap: () => context.go('/profile'),
          child: Row(children: [
            Container(
              width: 56,
              height: 56,
              alignment: Alignment.center,
              decoration: BoxDecoration(gradient: FF.brandGradient, borderRadius: BorderRadius.circular(18)),
              child: Text(
                (_name?.isNotEmpty ?? false) ? _name![0].toUpperCase() : 'F',
                style: const TextStyle(color: Colors.white, fontSize: 24, fontWeight: FontWeight.w800),
              ),
            ),
            const SizedBox(width: 14),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(_name ?? t('acc.menu.profile'), style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w800)),
                if (_tag != null) Text('@$_tag', textDirection: TextDirection.ltr, style: TextStyle(color: muted)),
              ]),
            ),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
              decoration: BoxDecoration(color: Colors.amber.withValues(alpha: 0.18), borderRadius: BorderRadius.circular(999)),
              child: Text(t('acc.menu.demo'), style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w700)),
            ),
          ]),
        ),
        const SizedBox(height: 18),
        Padding(
          padding: const EdgeInsetsDirectional.only(start: 4, bottom: 8),
          child: Text(t('acc.menu.sections'), style: TextStyle(color: muted, fontWeight: FontWeight.w700, letterSpacing: 0.6)),
        ),
        for (final (icon, title, body, route) in items)
          Padding(
            padding: const EdgeInsets.only(bottom: 10),
            child: GlassCard(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
              onTap: () => context.go(route),
              child: Row(children: [
                Icon(icon, color: Theme.of(context).colorScheme.primary),
                const SizedBox(width: 14),
                Expanded(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Text(title, style: const TextStyle(fontWeight: FontWeight.w700)),
                    Text(body, style: TextStyle(color: muted, fontSize: 12.5)),
                  ]),
                ),
                const Icon(Icons.chevron_right),
              ]),
            ),
          ),
        const SizedBox(height: 8),
        OutlinedButton.icon(
          key: const Key('menu-sign-out'),
          onPressed: () async {
            await ref.read(authControllerProvider.notifier).logout();
            if (context.mounted) context.go('/login');
          },
          icon: const Icon(Icons.logout),
          label: Text(t('acc.menu.signOut')),
        ),
      ],
    );
  }
}
