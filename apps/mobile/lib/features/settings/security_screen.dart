import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/account_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import '../auth/totp_screen.dart' show RecoveryCodesPanel;
import 'settings_widgets.dart';

/// Mobile #92 — Security: password, two-step sign-in, recovery codes,
/// passkeys, the anti-phishing code, biometric unlock, and recent activity.
/// Taking a factor away asks for a step-up first (the shared sheet), which the
/// service enforces.
class SecurityScreen extends ConsumerStatefulWidget {
  const SecurityScreen({super.key});
  @override
  ConsumerState<SecurityScreen> createState() => _SecurityScreenState();
}

class _SecurityScreenState extends ConsumerState<SecurityScreen> {
  final _current = TextEditingController();
  final _next = TextEditingController();
  final _phish = TextEditingController();
  Map<String, dynamic>? _totp;
  List<Map<String, dynamic>>? _passkeys;
  List<Map<String, dynamic>>? _activity;
  List<String>? _newCodes;
  bool _copied = false;
  bool _busy = false;
  String? _pwMsg;
  bool _pwOk = false;
  String? _phishMsg;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _current.dispose();
    _next.dispose();
    _phish.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final repo = ref.read(accountRepoProvider);
    try {
      final results = await Future.wait([repo.totpStatus(), repo.passkeys(), repo.activity(), repo.antiPhishing()]);
      if (!mounted) return;
      setState(() {
        _totp = results[0] as Map<String, dynamic>;
        _passkeys = results[1] as List<Map<String, dynamic>>;
        _activity = results[2] as List<Map<String, dynamic>>;
        _phish.text = (results[3] as String?) ?? '';
      });
    } catch (_) {
      if (mounted) setState(() => _error = ref.read(tProvider)('acc.sec.failed'));
    }
  }

  Future<void> _act(Future<void> Function() fn) async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await fn();
    } catch (_) {
      if (mounted) setState(() => _error = ref.read(tProvider)('acc.sec.failed'));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final repo = ref.read(accountRepoProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final enabled = _totp?['enabled'] == true;
    return SettingsScaffold(
      title: t('acc.sec.title'),
      onRefresh: _load,
      children: [
        if (_error != null) ErrorBanner(_error!),
        SettingsSection(
          icon: Icons.lock_outline,
          title: t('acc.sec.password'),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            GlassField(controller: _current, label: t('acc.sec.current'), obscure: true, autofillHints: const [AutofillHints.password]),
            const SizedBox(height: 10),
            GlassField(controller: _next, label: t('acc.sec.new'), obscure: true, autofillHints: const [AutofillHints.newPassword]),
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(t('acc.sec.newHint'), style: TextStyle(color: muted, fontSize: 12)),
            ),
            if (_pwMsg != null)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(_pwMsg!, style: TextStyle(color: _pwOk ? Colors.green.shade600 : Theme.of(context).colorScheme.error)),
              ),
            const SizedBox(height: 10),
            GradientButton(
              label: t('acc.sec.update'),
              loading: _busy,
              onPressed: () => _act(() async {
                try {
                  await repo.changePassword(_current.text, _next.text);
                  setState(() {
                    _pwOk = true;
                    _pwMsg = t('acc.sec.updated');
                  });
                } catch (e) {
                  setState(() {
                    _pwOk = false;
                    _pwMsg = statusOf(e) == 401 ? t('acc.sec.wrong') : t('acc.sec.failed');
                  });
                } finally {
                  _current.clear();
                  _next.clear();
                }
              }),
            ),
          ]),
        ),
        SettingsSection(
          icon: Icons.verified_user_outlined,
          title: t('acc.sec.totp'),
          trailing: _totp == null ? null : StatusPill(label: enabled ? t('acc.sec.totpOn') : t('acc.sec.totpOff'), on: enabled),
          child: Align(
            alignment: AlignmentDirectional.centerStart,
            child: enabled
                ? OutlinedButton(
                    onPressed: _busy
                        ? null
                        : () => _act(() async {
                              await guarded(context, ref, t('acc.sec.turnOffReason'), repo.totpDisable);
                              await _load();
                            }),
                    child: Text(t('acc.sec.turnOff')),
                  )
                : FilledButton(onPressed: () => context.go('/2fa?from=security'), child: Text(t('acc.sec.setUp'))),
          ),
        ),
        SettingsSection(
          icon: Icons.support_outlined,
          title: t('acc.sec.recovery'),
          child: _newCodes != null
              ? RecoveryCodesPanel(
                  codes: _newCodes!,
                  copied: _copied,
                  onCopy: () async {
                    await Clipboard.setData(ClipboardData(text: '${t('acc.rc.header')}\n\n${_newCodes!.join('\n')}'));
                    setState(() => _copied = true);
                  },
                  onDone: () {
                    setState(() {
                      _newCodes = null;
                      _copied = false;
                    });
                    _load();
                  },
                )
              : !enabled
                  ? Text(t('acc.sec.recoveryNone'), style: TextStyle(color: muted))
                  : Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      Text(t('acc.sec.remaining', {'count': _totp?['remaining'] ?? 0})),
                      const SizedBox(height: 8),
                      OutlinedButton(
                        onPressed: _busy
                            ? null
                            : () => _act(() async {
                                  List<String>? codes;
                                  await guarded(context, ref, t('acc.sec.regenerateReason'), () async {
                                    codes = await repo.regenerateRecovery();
                                  });
                                  if (codes != null) setState(() => _newCodes = codes);
                                }),
                        child: Text(t('acc.sec.regenerate')),
                      ),
                    ]),
        ),
        SettingsSection(
          icon: Icons.key_outlined,
          title: t('acc.sec.passkeys'),
          child: _passkeys == null
              ? const LinearProgressIndicator()
              : _passkeys!.isEmpty
                  ? Text(t('acc.sec.passkeysNone'), style: TextStyle(color: muted))
                  : Column(children: [
                      for (final k in _passkeys!)
                        ListTile(
                          contentPadding: EdgeInsets.zero,
                          leading: const Icon(Icons.key),
                          title: Text(t('acc.sec.passkeyItem', {'date': (k['createdAt'] as String? ?? '').split('T').first})),
                          trailing: TextButton(
                            onPressed: _busy
                                ? null
                                : () => _act(() async {
                                      await guarded(context, ref, t('acc.sec.removeReason'), () => repo.removePasskey(k['id'] as String));
                                      await _load();
                                    }),
                            child: Text(t('acc.sec.remove')),
                          ),
                        ),
                    ]),
        ),
        SettingsSection(
          icon: Icons.mark_email_read_outlined,
          title: t('acc.sec.antiPhishing'),
          subtitle: t('acc.sec.antiPhishingBody'),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            GlassField(controller: _phish, label: t('acc.sec.antiPhishing'), ltr: true),
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(_phishMsg ?? t('acc.sec.antiPhishingHint'), style: TextStyle(color: muted, fontSize: 12)),
            ),
            const SizedBox(height: 8),
            Align(
              alignment: AlignmentDirectional.centerStart,
              child: OutlinedButton(
                onPressed: _busy
                    ? null
                    : () => _act(() async {
                          final v = _phish.text.trim();
                          if (!RegExp(r'^[A-Za-z0-9]{3,16}$').hasMatch(v)) {
                            setState(() => _phishMsg = t('acc.sec.antiPhishingHint'));
                            return;
                          }
                          await repo.setAntiPhishing(v);
                          setState(() => _phishMsg = t('acc.sec.antiPhishingSaved'));
                        }),
                child: Text(MaterialLocalizations.of(context).saveButtonLabel),
              ),
            ),
          ]),
        ),
        SettingsSection(
          icon: Icons.fingerprint,
          title: t('acc.sec.biometric'),
          subtitle: t('acc.sec.biometricBody'),
          child: Align(
            alignment: AlignmentDirectional.centerStart,
            child: OutlinedButton(onPressed: () => context.go('/biometric'), child: Text(t('acc.sec.setUp'))),
          ),
        ),
        SettingsSection(
          icon: Icons.history,
          title: t('acc.sec.activity'),
          child: _activity == null
              ? const LinearProgressIndicator()
              : _activity!.isEmpty
                  ? Text(t('acc.sec.activityEmpty'), style: TextStyle(color: muted))
                  : Column(children: [
                      for (final a in _activity!.take(10))
                        ListTile(
                          dense: true,
                          contentPadding: EdgeInsets.zero,
                          title: Text(_actionLabel(t, a['action'] as String? ?? '')),
                          subtitle: Text(agoLabel(t, a['createdAt'] as String?)),
                          trailing: StatusPill(
                            label: a['outcome'] == 'success' ? '✓' : '✕',
                            on: a['outcome'] == 'success',
                          ),
                        ),
                    ]),
        ),
      ],
    );
  }
}

/// The audit action a person reads. Sign-ins and factor changes have their own
/// words; anything else reads as the generic line rather than a raw code.
String _actionLabel(Translator t, String action) => switch (action) {
      'login' => t('acc.act.login'),
      'passkey_login' => t('acc.act.passkey_login'),
      'login_locked' => t('acc.act.login_locked'),
      'logout' => t('acc.act.logout'),
      'password_changed' || 'password_reset' => t('acc.act.password'),
      'totp_enabled' || 'totp_disabled' || 'recovery_codes_generated' || 'recovery_code_used' => t('acc.act.twoStep'),
      'passkey_registered' || 'passkey_removed' => t('acc.act.passkey'),
      'session_revoked' || 'device_trusted' || 'device_untrusted' || 'device_removed' => t('acc.act.device'),
      'refresh_reuse_detected' => t('acc.act.stolen'),
      _ => t('acc.act.other'),
    };
