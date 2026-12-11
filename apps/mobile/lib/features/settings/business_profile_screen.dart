import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/account_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import 'settings_widgets.dart';

const _roles = ['admin', 'member', 'viewer'];

/// Mobile #91 — business profile: a business under the same sign-in, its team
/// and their roles. KYB itself is the merchant portal's (M06), on the web.
class BusinessProfileScreen extends ConsumerStatefulWidget {
  const BusinessProfileScreen({super.key});
  @override
  ConsumerState<BusinessProfileScreen> createState() => _BusinessProfileScreenState();
}

class _BusinessProfileScreenState extends ConsumerState<BusinessProfileScreen> {
  final _name = TextEditingController();
  final _legal = TextEditingController();
  final _handle = TextEditingController();
  List<Map<String, dynamic>>? _businesses;
  String? _selected;
  List<Map<String, dynamic>>? _members;
  String _role = 'member';
  bool _busy = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _name.dispose();
    _legal.dispose();
    _handle.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final repo = ref.read(accountRepoProvider);
    try {
      final r = await repo.profiles();
      final list = ((r['data'] as List?) ?? []).map((e) => Map<String, dynamic>.from(e as Map)).where((p) => p['type'] == 'business').toList();
      final sel = _selected ?? (list.isEmpty ? null : list.first['id'] as String);
      final members = sel == null ? null : await repo.members(sel);
      if (mounted) {
        setState(() {
          _businesses = list;
          _selected = sel;
          _members = members;
        });
      }
    } catch (_) {
      if (mounted) setState(() => _error = ref.read(tProvider)('acc.biz.failed'));
    }
  }

  Future<void> _create() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final p = await ref.read(accountRepoProvider).createBusiness(_name.text.trim(), _legal.text.trim());
      _selected = p['id'] as String?;
      _name.clear();
      _legal.clear();
      await _load();
    } catch (_) {
      setState(() => _error = ref.read(tProvider)('acc.biz.failed'));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _add() async {
    final t = ref.read(tProvider);
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final m = await ref.read(accountRepoProvider).addMember(_selected!, _handle.text, _role);
      _handle.clear();
      setState(() => _members = m);
    } catch (e) {
      final s = statusOf(e);
      setState(() => _error = s == 409 ? t('acc.biz.already') : s == 404 ? t('acc.biz.notFound') : t('acc.biz.failed'));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return SettingsScaffold(
      title: t('acc.biz.title'),
      onRefresh: _load,
      children: [
        if (_error != null) ErrorBanner(_error!),
        if (_businesses == null) const LinearProgressIndicator(),
        if (_businesses != null && _businesses!.isEmpty)
          Padding(padding: const EdgeInsets.only(bottom: 10), child: Text(t('acc.biz.none'), style: TextStyle(color: muted))),
        for (final b in _businesses ?? <Map<String, dynamic>>[])
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: GlassCard(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
              onTap: () {
                setState(() => _selected = b['id'] as String);
                _load();
              },
              child: Row(children: [
                Icon(Icons.storefront, color: b['id'] == _selected ? Theme.of(context).colorScheme.primary : muted),
                const SizedBox(width: 12),
                Expanded(child: Text(b['displayName'] as String? ?? '', style: const TextStyle(fontWeight: FontWeight.w700))),
                if (b['id'] == _selected) const Icon(Icons.check),
              ]),
            ),
          ),
        SettingsSection(
          icon: Icons.add_business_outlined,
          title: t('acc.biz.create'),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            GlassField(controller: _name, label: t('acc.biz.name'), onChanged: (_) => setState(() {})),
            const SizedBox(height: 10),
            GlassField(controller: _legal, label: t('acc.biz.legal')),
            const SizedBox(height: 10),
            GradientButton(label: t('acc.biz.create'), loading: _busy, onPressed: _name.text.trim().isEmpty ? null : _create),
          ]),
        ),
        if (_selected != null)
          SettingsSection(
            icon: Icons.groups_outlined,
            title: t('acc.biz.team'),
            child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              for (final m in _members ?? <Map<String, dynamic>>[])
                ListTile(
                  dense: true,
                  contentPadding: EdgeInsets.zero,
                  leading: const Icon(Icons.person_outline),
                  title: Text((m['displayName'] as String?) ?? '—'),
                  trailing: Text(t('acc.biz.role.${m['role']}')),
                ),
              const Divider(),
              Text(t('acc.biz.add'), style: const TextStyle(fontWeight: FontWeight.w700)),
              const SizedBox(height: 8),
              GlassField(controller: _handle, label: t('acc.biz.handle'), ltr: true, onChanged: (_) => setState(() {})),
              const SizedBox(height: 8),
              DropdownButton<String>(
                value: _role,
                isExpanded: true,
                onChanged: (r) => setState(() => _role = r ?? 'member'),
                items: [for (final r in _roles) DropdownMenuItem(value: r, child: Text(t('acc.biz.role.$r')))],
              ),
              const SizedBox(height: 8),
              GradientButton(label: t('acc.biz.add'), loading: _busy, onPressed: _handle.text.trim().isEmpty ? null : _add),
            ]),
          ),
        Text(t('acc.biz.kyb'), style: TextStyle(color: muted, fontSize: 12)),
      ],
    );
  }
}
