import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show PlatformException;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:local_auth/local_auth.dart';

import '../core/api_client.dart';
import '../core/i18n/i18n.dart';
import '../core/providers.dart';
import 'ui_kit.dart';

/// Completing a step-up in place, on the phone (P5.11).
///
/// ## Why this exists
///
/// Every mobile screen that met `step_up_required` — card reveal, card PIN,
/// bank transfer, new schedule — showed a "Verify" button that went to `/2fa`.
/// `/2fa` is TOTP *enrolment*: it sets up an authenticator and then continues
/// onboarding to KYC. It has no way to complete a step-up, so on mobile the card
/// number could never be revealed and a first bank transfer could never be sent.
/// The web had the identical loop and fixed it in P3 with `StepUpDialog`; the
/// mobile half was never done, and the P5 audit found it by following the
/// button.
///
/// The server was never the problem. `GET /auth/step-up` names the factor
/// (`totp` or `password`), `POST /auth/step-up` exchanges it for a short-lived
/// elevated access token, and that token replaces the ordinary one. This sheet
/// asks for exactly the factor the server named — never offering the weaker one
/// because it would be easier — and returns `true` once the client holds the
/// elevated token, so the caller can retry its own action.
///
/// The password or code lives in this sheet's controller for as long as the
/// request takes and is cleared when the sheet closes.
Future<bool> showStepUpSheet(BuildContext context, WidgetRef ref, {required String reason}) async {
  final ok = await showModalBottomSheet<bool>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    builder: (_) => _StepUpSheet(reason: reason),
  );
  return ok ?? false;
}

class _StepUpSheet extends ConsumerStatefulWidget {
  const _StepUpSheet({required this.reason});
  final String reason;

  @override
  ConsumerState<_StepUpSheet> createState() => _StepUpSheetState();
}

class _StepUpSheetState extends ConsumerState<_StepUpSheet> {
  final _value = TextEditingController();
  String? _method;
  String? _error;
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _value.clear();
    _value.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final t = ref.read(tProvider);
    try {
      final r = await ref.read(apiClientProvider).get('/auth/step-up');
      if (mounted) setState(() => _method = r['method'] as String?);
    } catch (_) {
      if (mounted) setState(() => _error = t('stepUp.loadFailed'));
    }
  }

  Future<void> _submit() async {
    final t = ref.read(tProvider);
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final api = ref.read(apiClientProvider);
      final r = await api.post(
        '/auth/step-up',
        body: _method == 'totp' ? {'totp': _value.text.trim()} : {'password': _value.text},
      );
      // The elevated token replaces the ordinary one rather than riding beside
      // it — the same choice the web makes. When it expires, the refresh flow
      // hands back an ordinary token and the next gated action asks again.
      api.setAccessToken(r['accessToken'] as String);
      _value.clear();
      if (mounted) Navigator.of(context).pop(true);
    } catch (e) {
      if (mounted) setState(() => _error = apiErrorMessage(e).isEmpty ? t('stepUp.failed') : apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final totp = _method == 'totp';
    final ready = _method != null && (totp ? _value.text.trim().length == 6 : _value.text.length >= 8);

    return Padding(
      padding: EdgeInsets.fromLTRB(20, 0, 20, 20 + MediaQuery.viewInsetsOf(context).bottom),
      child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Row(children: [
          Icon(Icons.verified_user_rounded, color: Theme.of(context).colorScheme.primary),
          const SizedBox(width: 10),
          Text(t('stepUp.title'), style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
        ]),
        const SizedBox(height: 6),
        Text(widget.reason, style: TextStyle(fontSize: 13, color: muted)),
        const SizedBox(height: 16),
        if (_method == null && _error == null)
          const Center(child: Padding(padding: EdgeInsets.all(12), child: CircularProgressIndicator()))
        else if (_method != null)
          TextField(
            key: const Key('step-up-field'),
            controller: _value,
            autofocus: true,
            obscureText: !totp,
            keyboardType: totp ? TextInputType.number : TextInputType.visiblePassword,
            maxLength: totp ? 6 : null,
            autofillHints: totp ? const [AutofillHints.oneTimeCode] : const [AutofillHints.password],
            decoration: InputDecoration(labelText: totp ? t('stepUp.totp') : t('stepUp.password')),
            onChanged: (_) => setState(() {}),
            onSubmitted: (_) => ready && !_busy ? _submit() : null,
          ),
        if (_error != null) ...[
          const SizedBox(height: 8),
          Text(_error!, style: TextStyle(color: Theme.of(context).colorScheme.error, fontSize: 13)),
        ],
        const SizedBox(height: 14),
        GradientButton(
          label: t('stepUp.confirm'),
          icon: Icons.lock_open_rounded,
          loading: _busy,
          onPressed: ready && !_busy ? _submit : null,
        ),
        TextButton(
          onPressed: () => Navigator.of(context).pop(false),
          child: Text(t('action.cancel')),
        ),
      ]),
    );
  }
}

/// A device biometric check before something sensitive is shown (P5.11).
///
/// The mobile screens doc asks for the card number to be revealed behind a
/// *biometric* step-up. The server's step-up is a password or TOTP, which
/// proves who holds the *account*; a fingerprint proves who is holding the
/// *phone* right now — which is the question that matters when a number is
/// about to be painted on its screen. So both run: this first, locally, and the
/// server's factor when the server asks for it.
///
/// Where the device has no enrolled biometrics — an emulator, the web preview,
/// a phone without a fingerprint set up — it answers `true`: refusing would
/// lock people out of their own card, and the server's step-up still stands
/// between the request and the number.
abstract class BiometricGate {
  Future<bool> confirm(String reason);
}

class LocalAuthBiometricGate implements BiometricGate {
  final _auth = LocalAuthentication();

  @override
  Future<bool> confirm(String reason) async {
    try {
      if (!await _auth.isDeviceSupported() || !await _auth.canCheckBiometrics) return true;
      if ((await _auth.getAvailableBiometrics()).isEmpty) return true;
      return await _auth.authenticate(
        localizedReason: reason,
        options: const AuthenticationOptions(biometricOnly: true, stickyAuth: true),
      );
    } on PlatformException {
      // Not available on this platform (the web preview) or not enrolled.
      return true;
    } on UnsupportedError {
      return true;
    }
  }
}

/// Overridable so integration tests can stand in for a fingerprint.
final biometricGateProvider = Provider<BiometricGate>((ref) => LocalAuthBiometricGate());
