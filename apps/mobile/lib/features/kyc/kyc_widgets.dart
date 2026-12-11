import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';

/// Shared scaffold for the 3-step KYC flow: progress dots + centered content.
class KycShell extends ConsumerWidget {
  const KycShell({
    super.key,
    required this.step,
    required this.icon,
    required this.title,
    required this.desc,
    required this.child,
    this.onBack,
  });
  final int step; // 0..2
  final IconData icon;
  final String title;
  final String desc;
  final Widget child;
  final VoidCallback? onBack;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final primary = Theme.of(context).colorScheme.primary;
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return Scaffold(
      appBar: AppBar(
        leading: onBack != null ? BackButton(onPressed: onBack) : null,
        title: Text(t('acc.kyc.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        child: SafeArea(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            Row(children: List.generate(3, (i) {
              final active = i <= step;
              return Expanded(
                child: AnimatedContainer(
                  duration: const Duration(milliseconds: 250),
                  height: 5,
                  margin: EdgeInsets.only(right: i < 2 ? 6 : 0),
                  decoration: BoxDecoration(color: active ? primary : Theme.of(context).dividerColor, borderRadius: BorderRadius.circular(4)),
                ),
              );
            })),
            const SizedBox(height: 28),
            Expanded(
              child: SingleChildScrollView(
                child: Center(
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: 440),
                    child: FadeInColumn(children: [
                      Center(
                        child: Container(
                          width: 64,
                          height: 64,
                          decoration: BoxDecoration(color: primary.withValues(alpha: 0.1), borderRadius: BorderRadius.circular(18)),
                          child: Icon(icon, color: primary, size: 30),
                        ),
                      ),
                      const SizedBox(height: 18),
                      Text(title, textAlign: TextAlign.center, style: const TextStyle(fontSize: 21, fontWeight: FontWeight.w800, letterSpacing: -0.4)),
                      const SizedBox(height: 8),
                      Text(desc, textAlign: TextAlign.center, style: TextStyle(color: muted, height: 1.5)),
                      const SizedBox(height: 24),
                      GlassCard(child: child),
                    ]),
                  ),
                ),
              ),
            ),
          ]),
        ),
        ),
      ),
    );
  }
}

/// [text] is a message key; the row translates it, so callers stay `const`.
class KycSuccessRow extends ConsumerWidget {
  const KycSuccessRow(this.text, {super.key});
  final String text;
  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(vertical: 12),
      decoration: BoxDecoration(
        color: const Color(0xFF0E9F6E).withValues(alpha: 0.1),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: const Color(0xFF0E9F6E).withValues(alpha: 0.3)),
      ),
      child: Row(mainAxisAlignment: MainAxisAlignment.center, children: [
        const Icon(Icons.check_circle, color: Color(0xFF0E9F6E), size: 18),
        const SizedBox(width: 8),
        Text(t(text), style: const TextStyle(color: Color(0xFF0E9F6E), fontWeight: FontWeight.w600)),
      ]),
    );
  }
}
