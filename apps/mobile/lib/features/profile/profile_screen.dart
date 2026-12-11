import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/providers.dart';
import '../../theme/app_theme.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';

/// Profile: view display name / type and claim a unique @tag.
class ProfileScreen extends ConsumerStatefulWidget {
  const ProfileScreen({super.key});
  @override
  ConsumerState<ProfileScreen> createState() => _ProfileScreenState();
}

class _ProfileScreenState extends ConsumerState<ProfileScreen> {
  final _tag = TextEditingController();
  Map<String, dynamic>? _profile;
  bool _loading = true;
  bool _saving = false;
  String? _error;
  String? _toast;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _tag.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final api = ref.read(apiClientProvider);
      final r = await api.get('/profile');
      final list = (r['data'] as List?) ?? [];
      if (mounted) {
        setState(() {
          _profile = list.isNotEmpty ? Map<String, dynamic>.from(list.first as Map) : null;
          _tag.text = (_profile?['tag'] as String?) ?? '';
          _loading = false;
        });
      }
    } catch (e) {
      if (mounted) setState(() { _error = apiErrorMessage(e); _loading = false; });
    }
  }

  Future<void> _claimTag() async {
    final tag = _tag.text.trim().toLowerCase();
    if (tag.length < 3) {
      setState(() => _error = ref.read(tProvider)('acc.pr.short'));
      return;
    }
    setState(() { _saving = true; _error = null; _toast = null; });
    try {
      final api = ref.read(apiClientProvider);
      await api.put('/profile/tag', body: {'tag': tag});
      if (mounted) setState(() => _toast = ref.read(tProvider)('acc.pr.claimed', {'tag': tag}));
      await _load();
    } catch (e) {
      setState(() => _error = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final name = (_profile?['displayName'] as String?) ?? t('acc.pr.yours');
    final type = (_profile?['type'] as String?) ?? 'personal';
    final tag = _profile?['tag'] as String?;
    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/home')),
        title: Text(t('acc.pr.title')),
        backgroundColor: Colors.transparent,
        actions: const [ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        child: SafeArea(
          child: Center(
            child: SingleChildScrollView(
              padding: const EdgeInsets.all(24),
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 440),
                child: _loading
                    ? const Padding(padding: EdgeInsets.all(48), child: CircularProgressIndicator())
                    : FadeInColumn(children: [
                        Center(
                          child: Container(
                            width: 84,
                            height: 84,
                            alignment: Alignment.center,
                            decoration: BoxDecoration(
                              gradient: FF.brandGradient,
                              borderRadius: BorderRadius.circular(26),
                              boxShadow: [BoxShadow(color: FF.darkPrimary.withValues(alpha: 0.4), blurRadius: 24, offset: const Offset(0, 10))],
                            ),
                            child: Text(
                              name.isNotEmpty ? name[0].toUpperCase() : 'F',
                              style: const TextStyle(color: Colors.white, fontSize: 36, fontWeight: FontWeight.w800),
                            ),
                          ),
                        ),

                        const SizedBox(height: 16),
                        Center(child: Text(name, style: const TextStyle(fontSize: 24, fontWeight: FontWeight.w800, letterSpacing: -0.5))),
                        const SizedBox(height: 4),
                        Center(
                          child: Container(
                            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                            decoration: BoxDecoration(
                              color: FF.violet.withValues(alpha: 0.12),
                              borderRadius: BorderRadius.circular(999),
                            ),
                            child: Text(
                              '${tag != null ? '@$tag · ' : ''}${type == 'business' ? t('acc.pr.business') : t('acc.pr.personal')}',
                              style: const TextStyle(color: FF.violet, fontSize: 12, fontWeight: FontWeight.w700),
                            ),
                          ),
                        ),
                        const SizedBox(height: 24),
                        GlassCard(
                          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                            Text(t('acc.pr.tagHeading'), style: TextStyle(color: muted, fontSize: 11, fontWeight: FontWeight.w700, letterSpacing: 1.2)),
                            const SizedBox(height: 6),
                            Text(t('acc.pr.tagBody'), style: TextStyle(color: muted, fontSize: 13)),
                            const SizedBox(height: 14),
                            GlassField(controller: _tag, label: t('acc.pr.tag'), icon: Icons.alternate_email, ltr: true),
                            if (_error != null) ErrorBanner(_error!),
                            if (_toast != null) ...[
                              const SizedBox(height: 10),
                              Text(_toast!, style: const TextStyle(color: FF.success, fontWeight: FontWeight.w700)),
                            ],
                            const SizedBox(height: 14),
                            GradientButton(label: tag == null ? t('acc.pr.claim') : t('acc.pr.update'), loading: _saving, onPressed: _claimTag),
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
