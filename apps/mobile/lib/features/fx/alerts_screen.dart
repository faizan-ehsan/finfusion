import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/providers.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';

class AlertsScreen extends ConsumerStatefulWidget {
  const AlertsScreen({super.key});
  @override
  ConsumerState<AlertsScreen> createState() => _AlertsScreenState();
}

class _AlertsScreenState extends ConsumerState<AlertsScreen> {
  final _from = TextEditingController(text: 'USD');
  final _to = TextEditingController(text: 'PKR');
  final _threshold = TextEditingController(text: '280');
  String _direction = 'above';
  List<Map<String, dynamic>>? _alerts;
  bool _busy = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _from.dispose();
    _to.dispose();
    _threshold.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final r = await ref.read(apiClientProvider).get('/fx/alerts');
      if (mounted) setState(() => _alerts = ((r['data'] as List?) ?? []).map((e) => Map<String, dynamic>.from(e as Map)).toList());
    } catch (_) {
      if (mounted) setState(() => _alerts = []);
    }
  }

  Future<void> _add() async {
    setState(() { _busy = true; _error = null; });
    try {
      await ref.read(apiClientProvider).post('/fx/alerts', body: {
        'fromAsset': _from.text.trim().toUpperCase(), 'toAsset': _to.text.trim().toUpperCase(),
        'direction': _direction, 'thresholdRate': _threshold.text.trim(),
      });
      await _load();
    } catch (e) {
      setState(() => _error = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _delete(String id) async {
    await ref.read(apiClientProvider).del('/fx/alerts/$id');
    await _load();
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final primary = Theme.of(context).colorScheme.primary;
    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/fx/rates')),
        title: Text(t('mfx.al.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        child: SafeArea(
          child: ListView(padding: const EdgeInsets.fromLTRB(20, 8, 20, 24), children: [
            FadeInColumn(children: [
              GradientTitle(t('mfx.al.title'), fontSize: 26),
              const SizedBox(height: 4),
              Text(t('mfx.al.subtitle'), style: TextStyle(color: muted, fontSize: 13.5)),
              const SizedBox(height: 16),
              GlassCard(
                child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                  Row(children: [
                    Expanded(child: _mini(_from, t('mfx.al.from'))),
                    const Padding(
                      padding: EdgeInsets.symmetric(horizontal: 8),
                      // A logical arrow: in Urdu the pair reads right to left.
                      child: Icon(Icons.arrow_forward_rounded, size: 18, textDirection: TextDirection.ltr),
                    ),
                    Expanded(child: _mini(_to, t('mfx.al.to'))),
                  ]),
                  const SizedBox(height: 10),
                  Row(children: [
                    Expanded(
                      child: Container(
                        padding: const EdgeInsets.symmetric(horizontal: 12),
                        height: 56,
                        decoration: BoxDecoration(
                          border: Border.all(color: Theme.of(context).dividerColor),
                          borderRadius: BorderRadius.circular(12),
                        ),
                        child: DropdownButtonHideUnderline(
                          child: DropdownButton<String>(
                            value: _direction,
                            isExpanded: true,
                            items: [
                              DropdownMenuItem(value: 'above', child: Text(t('mfx.al.above'))),
                              DropdownMenuItem(value: 'below', child: Text(t('mfx.al.below'))),
                            ],
                            onChanged: (v) => setState(() => _direction = v ?? 'above'),
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(child: _mini(_threshold, t('mfx.al.threshold'), number: true)),
                  ]),
                  if (_error != null) ErrorBanner(_error!),
                  const SizedBox(height: 12),
                  GradientButton(label: t('mfx.al.add'), icon: Icons.notifications_active_outlined, loading: _busy, onPressed: _add),
                ]),
              ),
              const SizedBox(height: 16),
              if (_alerts == null)
                const Center(child: Padding(padding: EdgeInsets.all(20), child: CircularProgressIndicator()))
              else if (_alerts!.isEmpty)
                GlassCard(child: Center(child: Text(t('mfx.al.none'), style: TextStyle(color: muted))))
              else
                ..._alerts!.map((a) => Padding(
                      padding: const EdgeInsets.only(bottom: 10),
                      child: GlassCard(
                        padding: const EdgeInsets.all(14),
                        child: Row(children: [
                          Icon(Icons.trending_up, color: primary),
                          const SizedBox(width: 12),
                          Expanded(
                            child: Text(
                                '${a['fromAsset']}/${a['toAsset']} '
                                '${a['direction'] == 'below' ? t('mfx.al.below') : t('mfx.al.above')} '
                                '${a['thresholdRate']}',
                                style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 13.5)),
                          ),
                          IconButton(
                            tooltip: t('mfx.al.delete'),
                            icon: const Icon(Icons.delete_outline, size: 20),
                            onPressed: () => _delete(a['id'] as String),
                          ),
                        ]),
                      ),
                    )),
            ]),
          ]),
        ),
      ),
    );
  }

  Widget _mini(TextEditingController c, String label, {bool number = false}) {
    return TextField(
      controller: c,
      keyboardType: number ? const TextInputType.numberWithOptions(decimal: true) : TextInputType.text,
      textCapitalization: number ? TextCapitalization.none : TextCapitalization.characters,
      decoration: InputDecoration(labelText: label),
    );
  }
}
