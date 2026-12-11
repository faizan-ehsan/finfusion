import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/account_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../widgets/common.dart';
import 'settings_widgets.dart';

/// The categories the notification templates declare — the same five the web
/// shows (security, money, account, business, general).
const _categories = ['security', 'money', 'account', 'business', 'general'];
const _channels = ['inApp', 'email', 'sms', 'push'];

/// Mobile #94 — notification preferences: a channel switch per category,
/// quiet hours (no push or SMS between two times, security excepted) and the
/// daily digest.
class NotificationPrefsScreen extends ConsumerStatefulWidget {
  const NotificationPrefsScreen({super.key});
  @override
  ConsumerState<NotificationPrefsScreen> createState() => _NotificationPrefsScreenState();
}

class _NotificationPrefsScreenState extends ConsumerState<NotificationPrefsScreen> {
  final Map<String, Map<String, bool>> _prefs = {};
  Map<String, dynamic>? _settings;
  String? _note;
  bool _noteOk = true;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final repo = ref.read(accountRepoProvider);
    try {
      final rows = await repo.preferences();
      final s = await repo.notifySettings();
      if (!mounted) return;
      setState(() {
        for (final c in _categories) {
          _prefs[c] = {for (final ch in _channels) ch: true};
        }
        for (final r in rows) {
          final c = r['category'] as String;
          _prefs[c] = {for (final ch in _channels) ch: r[ch] == true};
        }
        _settings = s;
      });
    } catch (_) {
      if (mounted) setState(() => _note = ref.read(tProvider)('acc.np.failed'));
    }
  }

  Future<void> _toggle(String category, String channel) async {
    final t = ref.read(tProvider);
    final before = Map<String, bool>.from(_prefs[category]!);
    setState(() => _prefs[category]![channel] = !(before[channel] ?? true));
    try {
      await ref.read(accountRepoProvider).setPreference(category, _prefs[category]!);
      setState(() {
        _note = t('acc.np.saved');
        _noteOk = true;
      });
    } catch (_) {
      setState(() {
        _prefs[category] = before;
        _note = t('acc.np.failed');
        _noteOk = false;
      });
    }
  }

  Future<void> _saveSettings(Map<String, Object?> patch) async {
    final t = ref.read(tProvider);
    try {
      // The time zone is left as the account has it (set from the web, or the
      // service default): Dart only knows an abbreviation like "PKT", which is
      // not the IANA name quiet hours are computed in.
      final s = await ref.read(accountRepoProvider).setNotifySettings(patch);
      setState(() {
        _settings = s;
        _note = t('acc.np.saved');
        _noteOk = true;
      });
    } catch (_) {
      setState(() {
        _note = t('acc.np.failed');
        _noteOk = false;
      });
    }
  }

  Future<String?> _pickTime(String current) async {
    final parts = current.split(':');
    final picked = await showTimePicker(
      context: context,
      initialTime: TimeOfDay(hour: int.tryParse(parts.first) ?? 22, minute: int.tryParse(parts.last) ?? 0),
    );
    if (picked == null) return null;
    return '${picked.hour.toString().padLeft(2, '0')}:${picked.minute.toString().padLeft(2, '0')}';
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final quiet = (_settings?['quietHours'] as Map?) ?? const {};
    final digest = (_settings?['digest'] as Map?) ?? const {};
    return SettingsScaffold(
      title: t('acc.np.title'),
      onRefresh: _load,
      children: [
        if (_note != null)
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: _noteOk
                ? Text(_note!, style: TextStyle(color: Colors.green.shade600))
                : ErrorBanner(_note!),
          ),
        if (_prefs.isEmpty) const LinearProgressIndicator(),
        for (final c in _categories)
          if (_prefs[c] != null)
            SettingsSection(
              icon: c == 'security' ? Icons.shield_outlined : Icons.notifications_outlined,
              title: t('acc.np.cat.$c'),
              subtitle: c == 'security' ? t('acc.np.securityNote') : null,
              child: Wrap(spacing: 8, runSpacing: 8, children: [
                for (final ch in _channels)
                  FilterChip(
                    label: Text(t('acc.np.ch.$ch')),
                    selected: _prefs[c]![ch] ?? true,
                    onSelected: (_) => _toggle(c, ch),
                  ),
              ]),
            ),
        if (_settings != null) ...[
          SettingsSection(
            icon: Icons.bedtime_outlined,
            title: t('acc.np.quiet'),
            subtitle: t('acc.np.quietBody'),
            trailing: Switch(
              value: quiet['enabled'] == true,
              onChanged: (v) => _saveSettings({'quietEnabled': v}),
            ),
            child: Row(children: [
              Expanded(
                child: OutlinedButton(
                  onPressed: quiet['enabled'] == true
                      ? () async {
                          final v = await _pickTime('${quiet['start'] ?? '22:00'}');
                          if (v != null) await _saveSettings({'quietStart': v});
                        }
                      : null,
                  child: Text('${t('acc.np.from')} ${quiet['start'] ?? '22:00'}'),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: OutlinedButton(
                  onPressed: quiet['enabled'] == true
                      ? () async {
                          final v = await _pickTime('${quiet['end'] ?? '07:00'}');
                          if (v != null) await _saveSettings({'quietEnd': v});
                        }
                      : null,
                  child: Text('${t('acc.np.to')} ${quiet['end'] ?? '07:00'}'),
                ),
              ),
            ]),
          ),
          SettingsSection(
            icon: Icons.mail_outline,
            title: t('acc.np.digest'),
            subtitle: t('acc.np.digestBody'),
            trailing: Switch(
              value: digest['enabled'] == true,
              onChanged: (v) => _saveSettings({'digestEnabled': v}),
            ),
            child: Row(children: [
              Expanded(child: Text(t('acc.np.digestAt', {'hour': '${(digest['hour'] ?? 8).toString().padLeft(2, '0')}:00'}), style: TextStyle(color: muted))),
              DropdownButton<int>(
                value: (digest['hour'] as num?)?.toInt() ?? 8,
                onChanged: digest['enabled'] == true ? (h) => _saveSettings({'digestHour': h}) : null,
                items: [for (var h = 0; h < 24; h++) DropdownMenuItem(value: h, child: Text('${h.toString().padLeft(2, '0')}:00'))],
              ),
            ]),
          ),
        ],
      ],
    );
  }
}
