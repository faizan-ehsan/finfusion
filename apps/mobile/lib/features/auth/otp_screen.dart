import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/providers.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';

class OtpScreen extends ConsumerStatefulWidget {
  const OtpScreen({super.key, required this.destination});
  final String destination;
  @override
  ConsumerState<OtpScreen> createState() => _OtpScreenState();
}

class _OtpScreenState extends ConsumerState<OtpScreen> {
  final _code = TextEditingController();
  bool _loading = false;
  String? _error;
  int _resendIn = 30;
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    _startTimer();
  }

  void _startTimer() {
    _timer?.cancel();
    setState(() => _resendIn = 30);
    _timer = Timer.periodic(const Duration(seconds: 1), (t) {
      if (_resendIn <= 0) {
        t.cancel();
      } else {
        setState(() => _resendIn--);
      }
    });
  }

  @override
  void dispose() {
    _timer?.cancel();
    _code.dispose();
    super.dispose();
  }

  Future<void> _verify() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final api = ref.read(apiClientProvider);
      await api.post('/otp/verify',
          body: {'destination': widget.destination, 'purpose': 'signup_verify', 'code': _code.text}, auth: false);
      if (mounted) context.go('/biometric');
    } catch (e) {
      setState(() => _error = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _resend() async {
    try {
      final api = ref.read(apiClientProvider);
      await api.post('/otp/request',
          body: {'destination': widget.destination, 'channel': 'email', 'purpose': 'signup_verify'}, auth: false);
      _startTimer();
    } catch (_) {}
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
                  constraints: const BoxConstraints(maxWidth: 420),
                  child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                    Center(
                      child: Container(
                        width: 56, height: 56,
                        decoration: BoxDecoration(color: primary.withValues(alpha: 0.1), borderRadius: BorderRadius.circular(16)),
                        child: Icon(Icons.mark_email_read_outlined, color: primary),
                      ),
                    ),
                    const SizedBox(height: 20),
                    Text(t('acc.otp.title'), textAlign: TextAlign.center, style: const TextStyle(fontSize: 24, fontWeight: FontWeight.bold)),
                    const SizedBox(height: 6),
                    Text(t('acc.otp.body', {'destination': widget.destination}),
                        textAlign: TextAlign.center, style: TextStyle(color: muted)),
                    const SizedBox(height: 28),
                    TextField(
                      controller: _code,
                      keyboardType: TextInputType.number,
                      textAlign: TextAlign.center,
                      maxLength: 6,
                      textDirection: TextDirection.ltr,
                      inputFormatters: [FilteringTextInputFormatter.digitsOnly],
                      onChanged: (_) => setState(() {}),
                      style: const TextStyle(fontSize: 28, fontWeight: FontWeight.bold, letterSpacing: 14),
                      decoration: const InputDecoration(counterText: '', hintText: '••••••'),
                    ),
                    if (_error != null) ErrorBanner(_error!),
                    const SizedBox(height: 16),
                    GradientButton(
                      label: t('acc.otp.verify'),
                      loading: _loading,
                      onPressed: (_loading || _code.text.length < 6) ? null : _verify,
                    ),
                    const SizedBox(height: 16),
                    Center(
                      child: _resendIn > 0
                          ? Text(t('acc.otp.resendIn', {'n': _resendIn}), style: TextStyle(color: muted))
                          : GestureDetector(
                              onTap: _resend,
                              child: Text(t('acc.otp.resend'), style: TextStyle(color: primary, fontWeight: FontWeight.w600)),
                            ),
                    ),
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
