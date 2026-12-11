import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/pay_links.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';

/// `/pay/scan` — scan to pay (mobile screen 20).
///
/// ## Why there is no camera here yet
///
/// Decoding a QR needs a scanner package (`mobile_scanner` or similar) and no
/// new dependency can currently be added to this repo. Rather than ship a
/// viewfinder that never finds anything — the worst outcome, because the user
/// keeps trying and blames themselves — this screen says plainly what it cannot
/// do and offers the path that always works.
///
/// Typing a @tag is not a lesser fallback: it reaches the same
/// `RecipientPicker` resolution, shows the same name before confirming, and is
/// faster than a scan for someone already in your contacts. The camera is an
/// optimisation for paying a stranger's printed code, and that is the case
/// stated below.
///
/// ## What it accepts
///
/// A bare `@tag`, or — since P6.11 — a business's pay link (a checkout, a
/// payment link or counter QR, an invoice, a subscription offer), pasted from a
/// message or a website. A link opens the app's own screen for it
/// (`payLinkRoute`), never the address it names: a QR is attacker-supplied
/// input, and following wherever it points would make the scanner an open
/// redirect that a stranger controls. Anything else is treated as a tag.
///
/// Every word is translated (it was English until P6.11).
class ScanScreen extends ConsumerStatefulWidget {
  const ScanScreen({super.key, this.next});

  /// Where a resolved handle should land — `/pay/send` unless told otherwise.
  final String? next;

  @override
  ConsumerState<ScanScreen> createState() => _ScanScreenState();
}

class _ScanScreenState extends ConsumerState<ScanScreen> {
  final _handle = TextEditingController();

  @override
  void dispose() {
    _handle.dispose();
    super.dispose();
  }

  void _go() {
    final raw = _handle.text.trim();
    if (raw.isEmpty) return;
    final link = payLinkRoute(raw);
    if (link != null) {
      context.go(link);
      return;
    }
    final tag = raw.startsWith('@') ? raw : '@${raw.replaceFirst(RegExp(r'^finfusion:', caseSensitive: false), '')}';
    context.go('${widget.next ?? '/pay/send'}?to=${Uri.encodeQueryComponent(tag)}');
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go(widget.next ?? '/pay')),
        title: Text(t('scan.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.7,
        child: SafeArea(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
            children: [
              FadeInColumn(children: [
                GlassCard(
                  child: Column(children: [
                    Icon(Icons.no_photography_outlined, size: 40, color: muted),
                    const SizedBox(height: 12),
                    Text(t('scan.noCamera'), style: const TextStyle(fontWeight: FontWeight.w700), textAlign: TextAlign.center),
                    const SizedBox(height: 6),
                    Text(t('scan.noCameraBody'), textAlign: TextAlign.center, style: TextStyle(fontSize: 12, color: muted)),
                  ]),
                ),
                const SizedBox(height: 24),
                GlassField(
                  key: const Key('scan-input'),
                  controller: _handle,
                  label: t('scan.input'),
                  icon: Icons.alternate_email_rounded,
                  ltr: true,
                  onChanged: (_) => setState(() {}),
                ),
                const SizedBox(height: 20),
                GradientButton(
                  key: const Key('scan-continue'),
                  label: t('scan.continue'),
                  icon: Icons.arrow_forward_rounded,
                  onPressed: _handle.text.trim().isEmpty ? null : _go,
                ),
              ]),
            ],
          ),
        ),
      ),
    );
  }
}
