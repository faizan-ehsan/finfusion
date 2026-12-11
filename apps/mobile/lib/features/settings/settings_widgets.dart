import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/account_repo.dart';
import '../../core/locale_provider.dart';
import '../../widgets/common.dart';
import '../../widgets/step_up_sheet.dart';
import '../../widgets/ui_kit.dart';

/// The frame every Menu-tab settings screen shares: a back arrow to the Menu,
/// the language and theme switches, the aurora, and a padded list.
class SettingsScaffold extends StatelessWidget {
  const SettingsScaffold({
    super.key,
    required this.title,
    required this.children,
    this.back = '/menu',
    this.onRefresh,
  });
  final String title;
  final List<Widget> children;
  final String back;
  final Future<void> Function()? onRefresh;

  @override
  Widget build(BuildContext context) {
    final list = ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
      children: children,
    );
    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go(back)),
        title: Text(title),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.5,
        child: SafeArea(
          child: Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 560),
              child: onRefresh == null ? list : RefreshIndicator(onRefresh: onRefresh!, child: list),
            ),
          ),
        ),
      ),
    );
  }
}

/// One titled card on a settings screen, with an optional trailing badge.
class SettingsSection extends StatelessWidget {
  const SettingsSection({super.key, required this.icon, required this.title, this.subtitle, this.trailing, required this.child});
  final IconData icon;
  final String title;
  final String? subtitle;
  final Widget? trailing;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final primary = Theme.of(context).colorScheme.primary;
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return Padding(
      padding: const EdgeInsets.only(bottom: 14),
      child: GlassCard(
        padding: const EdgeInsets.all(16),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Row(children: [
            Icon(icon, color: primary, size: 22),
            const SizedBox(width: 10),
            Expanded(child: Text(title, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700))),
            if (trailing != null) trailing!,
          ]),
          if (subtitle != null) ...[
            const SizedBox(height: 4),
            Text(subtitle!, style: TextStyle(color: muted, fontSize: 13, height: 1.35)),
          ],
          const SizedBox(height: 12),
          child,
        ]),
      ),
    );
  }
}

class StatusPill extends StatelessWidget {
  const StatusPill({super.key, required this.label, required this.on});
  final String label;
  final bool on;
  @override
  Widget build(BuildContext context) {
    final color = on ? Colors.green.shade600 : Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.6);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 3),
      decoration: BoxDecoration(color: (color ?? Colors.grey).withValues(alpha: 0.12), borderRadius: BorderRadius.circular(999)),
      child: Text(label, style: TextStyle(color: color, fontSize: 12, fontWeight: FontWeight.w700)),
    );
  }
}

/// Run an action the service gates behind a step-up; on `step_up_required`
/// ask for it with the shared sheet and retry once. Returns whether it ran.
Future<bool> guarded(BuildContext context, WidgetRef ref, String reason, Future<void> Function() run) async {
  try {
    await run();
    return true;
  } catch (e) {
    if (errorCodeOf(e) != 'step_up_required' || !context.mounted) rethrow;
    final ok = await showStepUpSheet(context, ref, reason: reason);
    if (!ok) return false;
    await run();
    return true;
  }
}

/// "5 min ago" in the reader's language, from the shared `acc.` strings.
String agoLabel(String Function(String, [Map<String, Object?>?]) t, String? iso) {
  final d = iso == null ? null : DateTime.tryParse(iso);
  if (d == null) return '—';
  final m = DateTime.now().difference(d).inMinutes;
  if (m < 1) return t('acc.when.now');
  if (m < 60) return t('acc.when.minutes', {'n': m});
  final h = m ~/ 60;
  if (h < 24) return t('acc.when.hours', {'n': h});
  return t('acc.when.days', {'n': h ~/ 24});
}
