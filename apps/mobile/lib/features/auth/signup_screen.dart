import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../theme/app_theme.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';

/// Step 1 of sign-up: account type, email, and terms. Password is collected on
/// the next screen (Set password) which performs the actual /auth/signup call.
class SignupScreen extends ConsumerStatefulWidget {
  const SignupScreen({super.key});
  @override
  ConsumerState<SignupScreen> createState() => _SignupScreenState();
}

class _SignupScreenState extends ConsumerState<SignupScreen> {
  final _email = TextEditingController();
  String _type = 'personal';
  bool _agree = false;
  String? _error;

  @override
  void dispose() {
    _email.dispose();
    super.dispose();
  }

  bool get _validEmail => RegExp(r'^[^@\s]+@[^@\s]+\.[^@\s]+$').hasMatch(_email.text.trim());

  void _continue() {
    if (!_validEmail) {
      setState(() => _error = ref.read(tProvider)('acc.su.badEmail'));
      return;
    }
    if (!_agree) {
      setState(() => _error = ref.read(tProvider)('acc.su.terms'));
      return;
    }
    final email = _email.text.trim().toLowerCase();
    context.go('/set-password?email=${Uri.encodeComponent(email)}&type=$_type');
  }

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
                      GradientTitle(t('acc.su.title'), fontSize: 28),
                      const SizedBox(height: 6),
                      Text(t('acc.su.subtitle'), style: TextStyle(color: muted)),
                      const SizedBox(height: 22),
                      GlassCard(
                        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                          Row(children: [
                            _TypeCard(icon: Icons.person_outline, label: t('acc.su.personal'), active: _type == 'personal', onTap: () => setState(() => _type = 'personal')),
                            const SizedBox(width: 12),
                            _TypeCard(icon: Icons.business_outlined, label: t('acc.su.business'), active: _type == 'business', onTap: () => setState(() => _type = 'business')),
                          ]),
                          const SizedBox(height: 18),
                          TextField(
                            controller: _email,
                            keyboardType: TextInputType.emailAddress,
                            autofillHints: const [AutofillHints.email],
                            onChanged: (_) => setState(() {}),
                            decoration: InputDecoration(labelText: t('acc.su.email'), prefixIcon: const Icon(Icons.mail_outline)),
                          ),
                          const SizedBox(height: 8),
                          InkWell(
                            onTap: () => setState(() => _agree = !_agree),
                            borderRadius: BorderRadius.circular(8),
                            child: Row(children: [
                              Checkbox(value: _agree, onChanged: (v) => setState(() => _agree = v ?? false)),
                              Expanded(child: Text(t('acc.su.agree'), style: TextStyle(color: muted, fontSize: 13))),
                            ]),
                          ),
                          if (_error != null) ErrorBanner(_error!),
                          const SizedBox(height: 12),
                          GradientButton(label: t('acc.su.continue'), onPressed: _continue),
                        ]),
                      ),
                      const SizedBox(height: 20),
                      Row(mainAxisAlignment: MainAxisAlignment.center, children: [
                        Text(t('acc.su.have'), style: TextStyle(color: muted)),
                        GestureDetector(
                          onTap: () => context.go('/login'),
                          child: Text(t('acc.su.signIn'), style: TextStyle(color: primary, fontWeight: FontWeight.w700)),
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
}

class _TypeCard extends StatelessWidget {
  const _TypeCard({required this.icon, required this.label, required this.active, required this.onTap});
  final IconData icon;
  final String label;
  final bool active;
  final VoidCallback onTap;
  @override
  Widget build(BuildContext context) {
    final primary = Theme.of(context).colorScheme.primary;
    return Expanded(
      child: GestureDetector(
        onTap: onTap,
        child: AnimatedContainer(
          duration: const Duration(milliseconds: 200),
          padding: const EdgeInsets.symmetric(vertical: 16),
          decoration: BoxDecoration(
            color: active ? primary.withValues(alpha: 0.1) : Theme.of(context).colorScheme.surface,
            borderRadius: BorderRadius.circular(FF.radius),
            border: Border.all(color: active ? primary : Theme.of(context).dividerColor, width: active ? 2 : 1),
          ),
          child: Column(children: [
            Icon(icon, color: active ? primary : Theme.of(context).textTheme.bodyMedium?.color),
            const SizedBox(height: 8),
            Text(label, style: TextStyle(fontWeight: FontWeight.w600, color: active ? primary : null)),
          ]),
        ),
      ),
    );
  }
}
