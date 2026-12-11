import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:qr_flutter/qr_flutter.dart';
import '../../core/account_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../theme/app_theme.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';

/// Mobile #7 — two-step (TOTP) setup: QR or manual key, a code to confirm, and
/// then the ten recovery codes the service returns once ("save to device
/// securely" — here, copied out, because a code kept only on the phone it
/// recovers is no recovery at all).
///
/// Reached from sign-up (`/2fa`, then KYC) and from Security (`?from=security`,
/// back to Security).
class TotpScreen extends ConsumerStatefulWidget {
  const TotpScreen({super.key});
  @override
  ConsumerState<TotpScreen> createState() => _TotpScreenState();
}

class _TotpScreenState extends ConsumerState<TotpScreen> {
  final _code = TextEditingController();
  bool _loading = true;
  bool _confirming = false;
  bool _already = false;
  String? _secret;
  String? _otpauth;
  String? _error;
  List<String>? _codes;
  bool _copied = false;

  @override
  void initState() {
    super.initState();
    _setup();
  }

  @override
  void dispose() {
    _code.dispose();
    super.dispose();
  }

  String get _next {
    final from = GoRouterState.of(context).uri.queryParameters['from'];
    return from == 'security' ? '/settings/security' : '/kyc/document';
  }

  Future<void> _setup() async {
    final repo = ref.read(accountRepoProvider);
    try {
      final status = await repo.totpStatus();
      if (status['enabled'] == true) {
        if (mounted) {
          setState(() {
            _already = true;
            _loading = false;
          });
        }
        return;
      }
      final r = await repo.totpSetup();
      if (mounted) {
        setState(() {
          _secret = r['secret'] as String?;
          _otpauth = r['otpauthUri'] as String?;
          _loading = false;
        });
      }
    } catch (_) {
      if (mounted) {
        setState(() {
          _error = ref.read(tProvider)('acc.sec.failed');
          _loading = false;
        });
      }
    }
  }

  Future<void> _confirm() async {
    if (_code.text.length < 6) return;
    setState(() {
      _confirming = true;
      _error = null;
    });
    try {
      final codes = await ref.read(accountRepoProvider).totpConfirm(_code.text);
      if (mounted) setState(() => _codes = codes);
    } catch (_) {
      setState(() {
        _error = ref.read(tProvider)('acc.totp.wrong');
        _code.clear();
      });
    } finally {
      if (mounted) setState(() => _confirming = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final primary = Theme.of(context).colorScheme.primary;
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return Scaffold(
      appBar: AppBar(
        title: Text(t('acc.totp.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        child: SafeArea(
          child: Center(
            child: SingleChildScrollView(
              padding: const EdgeInsets.all(24),
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 440),
                child: _loading
                    ? const Padding(padding: EdgeInsets.all(40), child: Center(child: CircularProgressIndicator()))
                    : _codes != null
                        ? RecoveryCodesPanel(
                            codes: _codes!,
                            copied: _copied,
                            onCopy: () async {
                              await Clipboard.setData(ClipboardData(text: '${t('acc.rc.header')}\n\n${_codes!.join('\n')}'));
                              setState(() => _copied = true);
                            },
                            onDone: () => context.go(_next),
                          )
                        : _already
                            ? Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                                Text(t('acc.totp.already'), style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w700)),
                                const SizedBox(height: 16),
                                GradientButton(label: t('acc.totp.skip'), onPressed: () => context.go(_next)),
                              ])
                            : Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                                Text(t('acc.totp.heading'), style: const TextStyle(fontSize: 24, fontWeight: FontWeight.w800, letterSpacing: -0.5)),
                                const SizedBox(height: 6),
                                Text(t('acc.totp.body'), style: TextStyle(color: muted, height: 1.5)),
                                const SizedBox(height: 20),
                                if (_otpauth != null)
                                  Center(
                                    child: Container(
                                      padding: const EdgeInsets.all(16),
                                      decoration: BoxDecoration(color: Colors.white, borderRadius: BorderRadius.circular(FF.radiusLg)),
                                      child: QrImageView(data: _otpauth!, size: 180, backgroundColor: Colors.white),
                                    ),
                                  ),
                                if (_secret != null) ...[
                                  const SizedBox(height: 16),
                                  _SecretRow(secret: _secret!, label: t('acc.totp.manual'), copy: t('acc.totp.copy')),
                                ],
                                const SizedBox(height: 20),
                                TextField(
                                  key: const Key('totp-code'),
                                  controller: _code,
                                  keyboardType: TextInputType.number,
                                  textAlign: TextAlign.center,
                                  textDirection: TextDirection.ltr,
                                  maxLength: 6,
                                  inputFormatters: [FilteringTextInputFormatter.digitsOnly],
                                  onChanged: (_) => setState(() {}),
                                  style: const TextStyle(fontSize: 24, fontWeight: FontWeight.bold, letterSpacing: 12),
                                  decoration: const InputDecoration(counterText: '', hintText: '••••••'),
                                ),
                                if (_error != null) ErrorBanner(_error!),
                                const SizedBox(height: 12),
                                GradientButton(
                                  label: t('acc.totp.turnOn'),
                                  loading: _confirming,
                                  onPressed: (_confirming || _code.text.length < 6) ? null : _confirm,
                                ),
                                const SizedBox(height: 8),
                                TextButton(
                                  onPressed: _confirming ? null : () => context.go(_next),
                                  child: Text(t('acc.totp.skip'), style: TextStyle(color: primary, fontWeight: FontWeight.w600)),
                                ),
                              ]),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// The ten one-time codes, shown once. "I have saved my codes" stays disabled
/// until they have been copied out — the phone they recover is the last place
/// they should live only.
class RecoveryCodesPanel extends ConsumerWidget {
  const RecoveryCodesPanel({super.key, required this.codes, required this.copied, required this.onCopy, required this.onDone});
  final List<String> codes;
  final bool copied;
  final VoidCallback onCopy;
  final VoidCallback onDone;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return GlassCard(
      key: const Key('recovery-codes'),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Text(t('acc.rc.title'), style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w800)),
        const SizedBox(height: 6),
        Text(t('acc.rc.body'), style: TextStyle(color: muted, height: 1.4)),
        const SizedBox(height: 14),
        Directionality(
          textDirection: TextDirection.ltr,
          child: Wrap(
            spacing: 16,
            runSpacing: 8,
            children: [
              for (final c in codes)
                SizedBox(
                  width: 130,
                  child: Text(c, style: const TextStyle(fontFamily: 'monospace', fontWeight: FontWeight.w700, letterSpacing: 1.5)),
                ),
            ],
          ),
        ),
        const SizedBox(height: 14),
        OutlinedButton.icon(
          onPressed: onCopy,
          icon: Icon(copied ? Icons.check : Icons.copy, size: 18),
          label: Text(copied ? t('acc.rc.copied') : t('acc.rc.copy')),
        ),
        const SizedBox(height: 10),
        GradientButton(label: t('acc.rc.saved'), onPressed: copied ? onDone : null),
        if (!copied) ...[
          const SizedBox(height: 6),
          Text(t('acc.rc.mustSave'), textAlign: TextAlign.center, style: TextStyle(color: muted, fontSize: 12)),
        ],
      ]),
    );
  }
}

class _SecretRow extends StatelessWidget {
  const _SecretRow({required this.secret, required this.label, required this.copy});
  final String secret;
  final String label;
  final String copy;
  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
      decoration: BoxDecoration(
        color: Theme.of(context).colorScheme.surface,
        borderRadius: BorderRadius.circular(FF.radius),
        border: Border.all(color: Theme.of(context).dividerColor),
      ),
      child: Row(children: [
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(label, style: TextStyle(color: muted, fontSize: 12)),
            const SizedBox(height: 2),
            Text(secret, textDirection: TextDirection.ltr, style: const TextStyle(fontFamily: 'monospace', fontWeight: FontWeight.w600, letterSpacing: 1)),
          ]),
        ),
        IconButton(
          icon: const Icon(Icons.copy, size: 18),
          tooltip: copy,
          onPressed: () => Clipboard.setData(ClipboardData(text: secret)),
        ),
      ]),
    );
  }
}
