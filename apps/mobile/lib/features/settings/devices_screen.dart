import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/account_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../core/providers.dart';
import '../../widgets/common.dart';
import 'settings_widgets.dart';

/// Mobile #93 — devices & sessions: every signed-in session (this phone's
/// marked and not revocable from here), every known device with trust and
/// removal. A trusted device skips the second step of a two-step sign-in.
class DevicesScreen extends ConsumerStatefulWidget {
  const DevicesScreen({super.key});
  @override
  ConsumerState<DevicesScreen> createState() => _DevicesScreenState();
}

class _DevicesScreenState extends ConsumerState<DevicesScreen> {
  List<Map<String, dynamic>>? _sessions;
  List<Map<String, dynamic>>? _devices;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final repo = ref.read(accountRepoProvider);
    try {
      final r = await Future.wait([repo.sessions(), repo.devices()]);
      if (mounted) {
        setState(() {
          _sessions = r[0];
          _devices = r[1];
          _error = null;
        });
      }
    } catch (_) {
      if (mounted) setState(() => _error = ref.read(tProvider)('acc.sec.failed'));
    }
  }

  Future<void> _act(Future<void> Function() fn) async {
    try {
      await fn();
      await _load();
    } catch (_) {
      if (mounted) setState(() => _error = ref.read(tProvider)('acc.sec.failed'));
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final repo = ref.read(accountRepoProvider);
    final mine = currentSessionId(ref.read(apiClientProvider));
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return SettingsScaffold(
      title: t('acc.dev.title'),
      onRefresh: _load,
      children: [
        if (_error != null) ErrorBanner(_error!),
        SettingsSection(
          icon: Icons.login,
          title: t('acc.dev.sessions'),
          child: _sessions == null
              ? const LinearProgressIndicator()
              : _sessions!.isEmpty
                  ? Text(t('acc.dev.noSessions'), style: TextStyle(color: muted))
                  : Column(children: [
                      for (final s in _sessions!)
                        ListTile(
                          contentPadding: EdgeInsets.zero,
                          leading: const Icon(Icons.phone_android),
                          title: Text(_agent(s['userAgent'] as String?) ?? t('acc.dev.unknown')),
                          subtitle: Text(
                            '${s['ip'] ?? '—'} · ${t('acc.dev.lastActive', {'when': agoLabel(t, s['lastSeenAt'] as String?)})}',
                          ),
                          trailing: s['id'] == mine
                              ? StatusPill(label: t('acc.dev.thisDevice'), on: true)
                              : TextButton(
                                  onPressed: () => _act(() => repo.revokeSession(s['id'] as String)),
                                  child: Text(t('acc.dev.revoke')),
                                ),
                        ),
                    ]),
        ),
        SettingsSection(
          icon: Icons.devices,
          title: t('acc.dev.devices'),
          child: _devices == null
              ? const LinearProgressIndicator()
              : _devices!.isEmpty
                  ? Text(t('acc.dev.noDevices'), style: TextStyle(color: muted))
                  : Column(children: [
                      for (final d in _devices!)
                        ListTile(
                          contentPadding: EdgeInsets.zero,
                          leading: Icon(d['trusted'] == true ? Icons.verified_user : Icons.devices_other),
                          title: Text((d['name'] as String?) ?? t('acc.dev.unknown')),
                          subtitle: Text(
                            '${d['trusted'] == true ? t('acc.dev.trusted') : t('acc.dev.untrusted')} · ${agoLabel(t, d['lastSeenAt'] as String?)}',
                          ),
                          trailing: Row(mainAxisSize: MainAxisSize.min, children: [
                            TextButton(
                              onPressed: () => _act(() => repo.trustDevice(d['id'] as String, d['trusted'] != true)),
                              child: Text(d['trusted'] == true ? t('acc.dev.untrust') : t('acc.dev.trust')),
                            ),
                            IconButton(
                              tooltip: t('acc.dev.remove'),
                              icon: const Icon(Icons.delete_outline),
                              onPressed: () => _act(() => repo.removeDevice(d['id'] as String)),
                            ),
                          ]),
                        ),
                    ]),
        ),
      ],
    );
  }
}

/// "Chrome · Windows" from a user agent; the browser and system names are
/// proper nouns and stay as they are.
String? _agent(String? ua) {
  if (ua == null || ua.isEmpty) return null;
  final browser = ua.contains('Edg/')
      ? 'Edge'
      : ua.contains('Chrome/')
          ? 'Chrome'
          : ua.contains('Firefox/')
              ? 'Firefox'
              : ua.contains('Safari/')
                  ? 'Safari'
                  : (ua.contains('Dart') || ua.contains('okhttp'))
                      ? 'FinFusion'
                      : null;
  final os = ua.contains('Android')
      ? 'Android'
      : (ua.contains('iPhone') || ua.contains('iPad'))
          ? 'iOS'
          : ua.contains('Windows')
              ? 'Windows'
              : ua.contains('Mac OS')
                  ? 'macOS'
                  : null;
  if (browser != null && os != null) return '$browser · $os';
  return browser ?? os ?? (ua.length > 28 ? '${ua.substring(0, 28)}…' : ua);
}
