import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:local_auth/local_auth.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../theme/app_theme.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';

/// Offer to enable device biometrics (Face ID / Touch ID / fingerprint) as a
/// fast unlock + step-up factor. Gracefully degrades where unavailable (web).
class BiometricScreen extends ConsumerStatefulWidget {
  const BiometricScreen({super.key});
  @override
  ConsumerState<BiometricScreen> createState() => _BiometricScreenState();
}

class _BiometricScreenState extends ConsumerState<BiometricScreen> {
  final _auth = LocalAuthentication();
  bool _checking = true;
  bool _available = false;
  bool _busy = false;
  String? _note;

  @override
  void initState() {
    super.initState();
    _probe();
  }

  Future<void> _probe() async {
    try {
      final supported = await _auth.isDeviceSupported();
      final canCheck = await _auth.canCheckBiometrics;
      if (mounted) setState(() => _available = supported && canCheck);
    } catch (_) {
      if (mounted) setState(() => _available = false);
    } finally {
      if (mounted) setState(() => _checking = false);
    }
  }

  Future<void> _enable() async {
    setState(() => _busy = true);
    try {
      final ok = await _auth.authenticate(
        localizedReason: ref.read(tProvider)('acc.bio.reason'),
        options: const AuthenticationOptions(biometricOnly: true, stickyAuth: true),
      );
      if (!mounted) return;
      if (ok) {
        context.go('/2fa');
      } else {
        setState(() => _note = ref.read(tProvider)('acc.bio.cancelled'));
      }
    } catch (_) {
      if (mounted) setState(() => _note = ref.read(tProvider)('acc.bio.unavailable'));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final primary = Theme.of(context).colorScheme.primary;
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return Scaffold(
      appBar: AppBar(backgroundColor: Colors.transparent, actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)]),
      extendBodyBehindAppBar: false,
      body: AuroraBackground(
        child: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(24),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 440),
              child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                Center(
                  child: Container(
                    width: 96,
                    height: 96,
                    decoration: BoxDecoration(
                      gradient: LinearGradient(colors: [primary.withValues(alpha: 0.18), FF.violet.withValues(alpha: 0.12)]),
                      borderRadius: BorderRadius.circular(28),
                    ),
                    child: Icon(Icons.fingerprint, size: 52, color: primary),
                  ),
                ),
                const SizedBox(height: 24),
                Text(t('acc.bio.title'), textAlign: TextAlign.center, style: const TextStyle(fontSize: 24, fontWeight: FontWeight.w800, letterSpacing: -0.5)),
                const SizedBox(height: 8),
                Text(
                  _checking
                      ? t('acc.bio.checking')
                      : _available
                          ? t('acc.bio.body')
                          : t('acc.bio.none'),
                  textAlign: TextAlign.center,
                  style: TextStyle(color: muted, height: 1.5),
                ),
                if (_note != null) ...[const SizedBox(height: 12), ErrorBanner(_note!)],
                const SizedBox(height: 28),
                if (_available)
                  GradientButton(label: t('acc.bio.enable'), icon: Icons.fingerprint, loading: _busy, onPressed: _enable),
                const SizedBox(height: 10),
                TextButton(
                  onPressed: _busy ? null : () => context.go('/2fa'),
                  child: Text(_available ? t('acc.bio.notNow') : t('acc.bio.continue'), style: TextStyle(color: primary, fontWeight: FontWeight.w600)),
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
