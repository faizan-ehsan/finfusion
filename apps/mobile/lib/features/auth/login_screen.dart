import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../core/account_repo.dart';
import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/providers.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';

/// Mobile #8 — sign in with email or phone and a password; then, when the
/// account has two-step sign-in on, the authenticator or a recovery code with
/// "remember this phone" (Phase 0–7 audit: the service never asked for the
/// second factor before, and a 2FA account answered here with no tokens).
class LoginScreen extends ConsumerStatefulWidget {
  const LoginScreen({super.key});
  @override
  ConsumerState<LoginScreen> createState() => _LoginScreenState();
}

class _LoginScreenState extends ConsumerState<LoginScreen> {
  final _id = TextEditingController();
  final _password = TextEditingController();
  final _code = TextEditingController();
  bool _obscure = true;
  bool _loading = false;
  String? _error;
  String? _mfaToken;
  bool _recovery = false;
  bool _remember = false;
  bool _expired = false;

  @override
  void dispose() {
    _id.dispose();
    _password.dispose();
    _code.dispose();
    super.dispose();
  }

  String _signInError(Object e) {
    final t = ref.read(tProvider);
    return switch (statusOf(e)) {
      401 => t('acc.login.invalid'),
      403 => t('acc.login.locked'),
      429 => t('acc.login.rateLimited'),
      _ => t('acc.login.failed'),
    };
  }

  Future<void> _signedIn(Map<String, dynamic> tokens) async {
    await ref.read(authControllerProvider.notifier).setSession(null, tokens);
    // The guard parks the intended destination in `next`. Honouring it is what
    // makes a deep link to a request or a payment link actually arrive.
    if (mounted) context.go(GoRouterState.of(context).uri.queryParameters['next'] ?? '/home');
  }

  Future<void> _submit() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final r = await ref.read(accountRepoProvider).login(_id.text, _password.text);
      if (r['mfaRequired'] == true) {
        setState(() {
          _mfaToken = r['mfaToken'] as String;
          _expired = false;
          _code.clear();
        });
      } else {
        await _signedIn(r);
      }
    } catch (e) {
      setState(() => _error = _signInError(e));
    } finally {
      _password.clear();
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _verify() async {
    final t = ref.read(tProvider);
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final tokens = await ref.read(accountRepoProvider).completeMfa(
            mfaToken: _mfaToken!,
            code: _recovery ? null : _code.text.trim(),
            recoveryCode: _recovery ? _code.text.trim().toUpperCase() : null,
            rememberDevice: _remember,
          );
      await _signedIn(tokens);
    } catch (e) {
      final status = statusOf(e);
      final expired = status == 401 && apiErrorMessage(e).contains('expired');
      setState(() {
        _expired = expired;
        _error = expired
            ? t('acc.mfa.expired')
            : status == 403
                ? t('acc.login.locked')
                : status == 429
                    ? t('acc.login.rateLimited')
                    : t('acc.mfa.wrong');
        _code.clear();
      });
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  void _startOver() => setState(() {
        _mfaToken = null;
        _error = null;
        _recovery = false;
        _code.clear();
      });

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final primary = Theme.of(context).colorScheme.primary;
    return Scaffold(
      body: AuroraBackground(
        child: SafeArea(
          child: Column(children: [
            const DemoBanner(),
            const Padding(
              padding: EdgeInsets.symmetric(horizontal: 16, vertical: 8),
              child: Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
                BrandMark(),
                Row(mainAxisSize: MainAxisSize.min, children: [LanguageToggle(), ThemeToggle()]),
              ]),
            ),
            Expanded(
              child: Center(
                child: SingleChildScrollView(
                  padding: const EdgeInsets.all(24),
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: 440),
                    child: FadeInColumn(children: [
                      GradientTitle(t('acc.login.title')),
                      const SizedBox(height: 8),
                      Text(t('acc.login.subtitle'), style: TextStyle(color: muted, fontSize: 15)),
                      const SizedBox(height: 24),
                      if (_mfaToken == null) _passwordCard(t, primary) else _mfaCard(t, primary, muted),
                      const SizedBox(height: 22),
                      if (_mfaToken == null)
                        Wrap(alignment: WrapAlignment.center, crossAxisAlignment: WrapCrossAlignment.center, children: [
                          Text('${t('acc.login.new')} ', style: TextStyle(color: muted)),
                          GestureDetector(
                            onTap: () => context.go('/signup'),
                            child: Text(t('acc.login.create'), style: TextStyle(color: primary, fontWeight: FontWeight.w700)),
                          ),
                        ]),
                    ]),
                  ),
                ),
              ),
            ),
          ]),
        ),
      ),
    );
  }

  Widget _passwordCard(Translator t, Color primary) => GlassCard(
        child: AutofillGroup(
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            GlassField(
              key: const Key('login-identifier'),
              controller: _id,
              label: t('acc.login.identifier'),
              icon: Icons.alternate_email,
              keyboardType: TextInputType.emailAddress,
              autofillHints: const [AutofillHints.username],
              ltr: true,
            ),
            const SizedBox(height: 16),
            GlassField(
              key: const Key('login-password'),
              controller: _password,
              label: t('acc.login.password'),
              icon: Icons.lock_outline,
              obscure: _obscure,
              autofillHints: const [AutofillHints.password],
              suffix: IconButton(
                tooltip: t('acc.login.showPassword'),
                icon: Icon(_obscure ? Icons.visibility_outlined : Icons.visibility_off_outlined),
                onPressed: () => setState(() => _obscure = !_obscure),
              ),
            ),
            Align(
              alignment: AlignmentDirectional.centerEnd,
              child: TextButton(
                onPressed: () => context.go('/forgot-password'),
                child: Text(t('acc.login.forgot'), style: TextStyle(color: primary, fontWeight: FontWeight.w600, fontSize: 13)),
              ),
            ),
            if (_error != null) ErrorBanner(_error!),
            const SizedBox(height: 8),
            GradientButton(label: t('acc.login.submit'), loading: _loading, onPressed: _submit),
          ]),
        ),
      );

  Widget _mfaCard(Translator t, Color primary, Color? muted) => GlassCard(
        key: const Key('login-mfa'),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Row(children: [
            Icon(Icons.verified_user_outlined, color: primary),
            const SizedBox(width: 8),
            Expanded(child: Text(t('acc.mfa.title'), style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w800))),
          ]),
          const SizedBox(height: 6),
          Text(_recovery ? t('acc.mfa.recoverySubtitle') : t('acc.mfa.subtitle'), style: TextStyle(color: muted)),
          const SizedBox(height: 16),
          TextField(
            key: const Key('login-mfa-code'),
            controller: _code,
            autofocus: true,
            textAlign: TextAlign.center,
            textDirection: TextDirection.ltr,
            keyboardType: _recovery ? TextInputType.text : TextInputType.number,
            maxLength: _recovery ? 12 : 6,
            autofillHints: _recovery ? null : const [AutofillHints.oneTimeCode],
            inputFormatters: _recovery ? null : [FilteringTextInputFormatter.digitsOnly],
            onChanged: (_) => setState(() {}),
            style: TextStyle(fontSize: 22, fontWeight: FontWeight.bold, letterSpacing: _recovery ? 3 : 10),
            decoration: InputDecoration(counterText: '', labelText: _recovery ? t('acc.mfa.recovery') : t('acc.mfa.code')),
          ),
          const SizedBox(height: 8),
          CheckboxListTile(
            contentPadding: EdgeInsets.zero,
            controlAffinity: ListTileControlAffinity.leading,
            value: _remember,
            onChanged: (v) => setState(() => _remember = v ?? false),
            title: Text(t('acc.mfa.remember')),
            subtitle: Text(t('acc.mfa.rememberHint')),
          ),
          if (_error != null) ErrorBanner(_error!),
          const SizedBox(height: 8),
          if (_expired)
            GradientButton(label: t('acc.mfa.back'), onPressed: _startOver)
          else
            GradientButton(
              label: t('acc.mfa.verify'),
              loading: _loading,
              onPressed: (_code.text.trim().length >= (_recovery ? 8 : 6)) ? _verify : null,
            ),
          const SizedBox(height: 4),
          Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
            Flexible(
              child: TextButton(
                onPressed: () => setState(() {
                  _recovery = !_recovery;
                  _error = null;
                  _code.clear();
                }),
                child: Text(_recovery ? t('acc.mfa.useCode') : t('acc.mfa.useRecovery'), style: TextStyle(color: primary)),
              ),
            ),
            TextButton(onPressed: _startOver, child: Text(t('acc.mfa.back'))),
          ]),
        ]),
      );
}
