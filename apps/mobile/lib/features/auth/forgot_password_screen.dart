import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/providers.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';

/// Password recovery: request a reset code by email, then set a new password.
class ForgotPasswordScreen extends ConsumerStatefulWidget {
  const ForgotPasswordScreen({super.key});
  @override
  ConsumerState<ForgotPasswordScreen> createState() => _ForgotPasswordScreenState();
}

class _ForgotPasswordScreenState extends ConsumerState<ForgotPasswordScreen> {
  final _email = TextEditingController();
  final _code = TextEditingController();
  final _password = TextEditingController();
  int _step = 0; // 0 = request, 1 = reset, 2 = done
  bool _busy = false;
  bool _obscure = true;
  String? _error;

  @override
  void dispose() {
    _email.dispose();
    _code.dispose();
    _password.dispose();
    super.dispose();
  }

  Future<void> _request() async {
    if (!RegExp(r'^[^@\s]+@[^@\s]+\.[^@\s]+$').hasMatch(_email.text.trim())) {
      setState(() => _error = ref.read(tProvider)('acc.fp.badEmail'));
      return;
    }
    setState(() { _busy = true; _error = null; });
    try {
      final api = ref.read(apiClientProvider);
      await api.post('/auth/forgot-password',
          body: {'email': _email.text.trim().toLowerCase()}, auth: false);
      if (mounted) setState(() => _step = 1);
    } catch (e) {
      setState(() => _error = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _reset() async {
    if (_code.text.length < 6 || _password.text.length < 10) {
      setState(() => _error = ref.read(tProvider)('acc.fp.badCode'));
      return;
    }
    setState(() { _busy = true; _error = null; });
    try {
      final api = ref.read(apiClientProvider);
      await api.post('/auth/reset-password',
          body: {
            'email': _email.text.trim().toLowerCase(),
            'code': _code.text,
            'newPassword': _password.text,
          },
          auth: false);
      if (mounted) setState(() => _step = 2);
    } catch (e) {
      setState(() => _error = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/login')),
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
                child: FadeInColumn(children: [
                  GradientTitle(
                    _step == 0 ? t('acc.fp.title0') : (_step == 1 ? t('acc.fp.title1') : t('acc.fp.title2')),
                    fontSize: 26,
                  ),
                  const SizedBox(height: 8),
                  Text(
                    _step == 0
                        ? t('acc.fp.body0')
                        : (_step == 1
                            ? t('acc.fp.body1', {'email': _email.text.trim()})
                            : t('acc.fp.body2')),
                    style: TextStyle(color: muted, height: 1.5),
                  ),
                  const SizedBox(height: 22),

                  GlassCard(
                    child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                      if (_step == 0) ...[
                        GlassField(
                          controller: _email,
                          label: t('acc.fp.email'),
                          icon: Icons.mail_outline,
                          keyboardType: TextInputType.emailAddress,
                          autofillHints: const [AutofillHints.email],
                        ),
                        if (_error != null) ErrorBanner(_error!),
                        const SizedBox(height: 14),
                        GradientButton(label: t('acc.fp.send'), loading: _busy, onPressed: _request),
                      ] else if (_step == 1) ...[
                        GlassField(
                          controller: _code,
                          label: t('acc.fp.code'),
                          icon: Icons.pin_outlined,
                          keyboardType: TextInputType.number,
                        ),
                        const SizedBox(height: 14),
                        GlassField(
                          controller: _password,
                          label: t('acc.fp.new'),
                          icon: Icons.lock_outline,
                          obscure: _obscure,
                          suffix: IconButton(
                            tooltip: t('acc.fp.show'),
                            icon: Icon(_obscure ? Icons.visibility_outlined : Icons.visibility_off_outlined),
                            onPressed: () => setState(() => _obscure = !_obscure),
                          ),
                        ),

                        if (_error != null) ErrorBanner(_error!),
                        const SizedBox(height: 14),
                        GradientButton(label: t('acc.fp.set'), loading: _busy, onPressed: _reset),
                      ] else ...[
                        const Icon(Icons.check_circle, color: Color(0xFF0E9F6E), size: 48),
                        const SizedBox(height: 14),
                        GradientButton(label: t('acc.fp.back'), onPressed: () => context.go('/login')),
                      ],
                    ]),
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
