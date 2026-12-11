import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/providers.dart';
import '../../theme/app_theme.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';

/// Step 2 of sign-up: choose a password. This performs the /auth/signup call
/// (backend requires email + password together), stores the session, then
/// routes to email verification.
class SetPasswordScreen extends ConsumerStatefulWidget {
  const SetPasswordScreen({super.key, required this.email});
  final String email;
  @override
  ConsumerState<SetPasswordScreen> createState() => _SetPasswordScreenState();
}

class _SetPasswordScreenState extends ConsumerState<SetPasswordScreen> {
  final _password = TextEditingController();
  bool _obscure = true;
  bool _loading = false;
  String? _error;

  int _strength(String pw) {
    var s = 0;
    if (pw.length >= 10) s++;
    if (RegExp(r'[A-Z]').hasMatch(pw) && RegExp(r'[a-z]').hasMatch(pw)) s++;
    if (RegExp(r'\d').hasMatch(pw)) s++;
    if (RegExp(r'[^A-Za-z0-9]').hasMatch(pw)) s++;
    return s;
  }

  @override
  void dispose() {
    _password.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (_strength(_password.text) < 2) {
      setState(() => _error = ref.read(tProvider)('acc.sp.weak'));
      return;
    }
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final api = ref.read(apiClientProvider);
      final res = await api.post('/auth/signup', body: {'email': widget.email, 'password': _password.text}, auth: false);
      await ref.read(authControllerProvider.notifier).setSession(res['userId'] as String?, res['tokens'] as Map<String, dynamic>);
      if (mounted) context.go('/verify-otp?dest=${Uri.encodeComponent(widget.email)}');
    } catch (e) {
      setState(() => _error = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final primary = Theme.of(context).colorScheme.primary;
    final s = _strength(_password.text);
    final labels = [t('acc.sp.s1'), t('acc.sp.s2'), t('acc.sp.s3'), t('acc.sp.s4')];
    return Scaffold(
      appBar: AppBar(leading: BackButton(onPressed: () => context.go('/signup')), actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)]),
      body: AuroraBackground(
        child: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(24),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 440),
              child: FadeInColumn(children: [
                Container(
                  width: 56,
                  height: 56,
                  decoration: BoxDecoration(color: primary.withValues(alpha: 0.1), borderRadius: BorderRadius.circular(16)),
                  child: Icon(Icons.lock_outline, color: primary),
                ),
                const SizedBox(height: 18),
                GradientTitle(t('acc.sp.title'), fontSize: 26),
                const SizedBox(height: 6),
                Text(t('acc.sp.secure', {'email': widget.email}), style: TextStyle(color: muted)),
                const SizedBox(height: 24),
                TextField(
                  controller: _password,
                  obscureText: _obscure,
                  autofillHints: const [AutofillHints.newPassword],
                  onChanged: (_) => setState(() {}),
                  decoration: InputDecoration(
                    labelText: t('acc.sp.password'),
                    prefixIcon: const Icon(Icons.lock_outline),
                    suffixIcon: IconButton(
                      tooltip: t('acc.fp.show'),
                      icon: Icon(_obscure ? Icons.visibility_outlined : Icons.visibility_off_outlined),
                      onPressed: () => setState(() => _obscure = !_obscure),
                    ),
                  ),
                ),
                if (_password.text.isNotEmpty) ...[
                  const SizedBox(height: 10),
                  Row(children: [
                    ...List.generate(4, (i) {
                      final on = i < s;
                      final color = s <= 1 ? FF.danger : (s == 2 ? FF.accent : FF.success);
                      return Expanded(
                        child: Container(
                          height: 5,
                          margin: EdgeInsetsDirectional.only(end: i < 3 ? 6 : 0),
                          decoration: BoxDecoration(color: on ? color : Theme.of(context).dividerColor, borderRadius: BorderRadius.circular(4)),
                        ),
                      );
                    }),
                  ]),
                  const SizedBox(height: 6),
                  Text(labels[(s - 1).clamp(0, 3)], style: TextStyle(color: muted, fontSize: 12)),
                ],
                if (_error != null) ErrorBanner(_error!),
                const SizedBox(height: 20),
                GradientButton(label: t('acc.sp.create'), loading: _loading, onPressed: _submit),
              ]),
            ),
          ),
        ),
        ),
      ),
    );
  }
}
