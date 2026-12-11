import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/money_repo.dart';
import '../../core/providers.dart';
import '../../theme/app_theme.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';

/// Ledger entry types as message keys — the same words the web wallet uses.
const _typeLabels = {
  'demo_funding': 'mw.t.demo_funding',
  'fx_convert_out': 'mw.t.fx_convert_out',
  'fx_convert_in': 'mw.t.fx_convert_in',
  'p2p_transfer': 'mw.t.p2p_transfer',
  'fee': 'mw.t.fee',
  'hold': 'mw.t.hold',
  'release': 'mw.t.release',
};

class WalletDetailScreen extends ConsumerStatefulWidget {
  const WalletDetailScreen({super.key, required this.asset});
  final String asset;
  @override
  ConsumerState<WalletDetailScreen> createState() => _WalletDetailScreenState();
}

class _WalletDetailScreenState extends ConsumerState<WalletDetailScreen> {
  List<Map<String, dynamic>>? _history;
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  /// Why this wallet can't be closed yet, or null if it can.
  /// Mirrors the server rule so the reason is visible before tapping.
  String? _closeBlocker(WalletInfo w) {
    final total = (double.tryParse(w.available) ?? 0) +
        (double.tryParse(w.held) ?? 0) +
        (double.tryParse(w.pending) ?? 0);
    final t = ref.read(tProvider);
    if (total > 0) return t('mw.blockBalance');
    if (w.isPrimary) return t('mw.blockPrimary');
    return null;
  }

  Future<void> _run(Future<void> Function() action, String fallback) async {
    setState(() => _busy = true);
    try {
      await action();
      ref.invalidate(walletsProvider);
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(apiErrorMessage(e).isEmpty ? fallback : apiErrorMessage(e))),
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _confirmClose() async {
    final t = ref.read(tProvider);
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(t('mw.closeTitle', {'asset': widget.asset})),
        content: Text(t('mw.closeBody', {'asset': widget.asset})),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text(t('mw.cancel'))),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: FF.danger),
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(t('mw.close')),
          ),
        ],
      ),
    );
    if (ok != true) return;
    await _run(
      () => ref.read(apiClientProvider).post('/wallets/${widget.asset}/close'),
      t('mw.closeFailed'),
    );
  }

  Future<void> _load() async {
    try {
      final api = ref.read(apiClientProvider);
      final r = await api.get('/wallets/${widget.asset}/history');
      if (mounted) {
        setState(() => _history =
            ((r['data'] as List?) ?? []).map((e) => Map<String, dynamic>.from(e as Map)).toList());
      }
    } catch (_) {
      if (mounted) setState(() => _history = []);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final wallets = ref.watch(walletsProvider).value;
    final w = wallets?.wallets.where((x) => x.asset == widget.asset).firstOrNull;
    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/wallets')),
        title: Text(widget.asset),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.8,
        child: SafeArea(
          child: ListView(padding: const EdgeInsets.fromLTRB(20, 8, 20, 24), children: [
            FadeInColumn(children: [
              Container(
                padding: const EdgeInsets.all(22),
                decoration: BoxDecoration(
                  gradient: FF.brandGradient,
                  borderRadius: BorderRadius.circular(FF.radiusLg),
                  boxShadow: [BoxShadow(color: FF.darkPrimary.withValues(alpha: 0.4), blurRadius: 30, offset: const Offset(0, 14))],
                ),
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(w?.name ?? widget.asset, style: TextStyle(color: Colors.white.withValues(alpha: 0.8), fontSize: 13)),
                  const SizedBox(height: 6),
                  Text('${w?.available ?? '…'} ${widget.asset}',
                      style: const TextStyle(color: Colors.white, fontSize: 30, fontWeight: FontWeight.w800, letterSpacing: -1)),
                  const SizedBox(height: 12),
                  Row(children: [
                    _Chip(label: t('mw.heldChip'), value: w?.held ?? '…'),
                    const SizedBox(width: 10),
                    _Chip(label: t('mw.pendingChip'), value: w?.pending ?? '…'),
                  ]),
                ]),
              ),
              const SizedBox(height: 14),
              GradientButton(label: t('mw.convertAsset', {'asset': widget.asset}), icon: Icons.swap_vert, onPressed: () => context.go('/convert')),
              // M02 §2: open/close controls on the wallet detail screen.
              if (w != null) ...[
                const SizedBox(height: 10),
                if (w.status == 'closed')
                  GlassCard(
                    child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      Text(t('mw.closedNote'),
                          style: TextStyle(color: muted, fontSize: 13)),
                      const SizedBox(height: 10),
                      OutlinedButton.icon(
                        onPressed: _busy
                            ? null
                            : () => _run(
                                  () => ref
                                      .read(apiClientProvider)
                                      .post('/wallets', body: {'asset': widget.asset})
                                      .then((_) {}),
                                  t('mw.reopenFailed'),
                                ),
                        icon: const Icon(Icons.restart_alt, size: 18),
                        label: Text(t('mw.reopen', {'asset': widget.asset})),
                      ),
                    ]),
                  )
                else
                  Row(children: [
                    if (!w.isPrimary)
                      Expanded(
                        child: OutlinedButton.icon(
                          onPressed: _busy
                              ? null
                              : () => _run(
                                    () => ref
                                        .read(apiClientProvider)
                                        .put('/wallets/primary', body: {'asset': widget.asset})
                                        .then((_) {}),
                                    t('mw.primaryFailed'),
                                  ),
                          icon: const Icon(Icons.star_outline, size: 18),
                          label: Text(t('mw.makePrimary')),
                        ),
                      ),
                    if (!w.isPrimary) const SizedBox(width: 10),
                    Expanded(
                      child: Tooltip(
                        message: _closeBlocker(w) ?? t('mw.closeThis'),
                        child: OutlinedButton.icon(
                          onPressed: (_busy || _closeBlocker(w) != null) ? null : _confirmClose,
                          icon: const Icon(Icons.archive_outlined, size: 18),
                          label: Text(t('mw.close')),
                        ),
                      ),
                    ),
                  ]),
                if (w.status != 'closed' && _closeBlocker(w) != null)
                  Padding(
                    padding: const EdgeInsets.only(top: 8),
                    child: Text(_closeBlocker(w)!, style: TextStyle(color: muted, fontSize: 12)),
                  ),
              ],
              const SizedBox(height: 20),
              Text(t('mw.activity'), style: TextStyle(color: muted, fontSize: 12, fontWeight: FontWeight.w700, letterSpacing: 1.2)),
              const SizedBox(height: 10),
              if (_history == null)
                const Center(child: Padding(padding: EdgeInsets.all(24), child: CircularProgressIndicator()))
              else if (_history!.isEmpty)
                GlassCard(child: Center(child: Text(t('mw.noActivity'), style: TextStyle(color: muted))))
              else
                ..._history!.map((h) => _HistoryTile(h: h, scale: w?.scale ?? 2, muted: muted)),
            ]),
          ]),
        ),
      ),
    );
  }
}

class _Chip extends StatelessWidget {
  const _Chip({required this.label, required this.value});
  final String label, value;
  @override
  Widget build(BuildContext context) {
    return Expanded(
      child: Container(
        padding: const EdgeInsets.symmetric(vertical: 8, horizontal: 10),
        decoration: BoxDecoration(
          color: Colors.white.withValues(alpha: 0.16),
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: Colors.white.withValues(alpha: 0.2)),
        ),
        child: Column(children: [
          Text(label, style: TextStyle(color: Colors.white.withValues(alpha: 0.7), fontSize: 11)),
          Text(value, style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w700, fontSize: 13)),
        ]),
      ),
    );
  }
}

class _HistoryTile extends ConsumerWidget {
  const _HistoryTile({required this.h, required this.scale, this.muted});
  final Map<String, dynamic> h;
  final int scale;
  final Color? muted;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final credit = h['direction'] == 'CR';
    final minor = double.tryParse(h['amountMinor']?.toString() ?? '0') ?? 0;
    final major = minor / _pow10(scale);
    final color = credit ? FF.success : FF.danger;
    final sub = h['sub']?.toString() ?? '';
    final when = DateTime.tryParse(h['createdAt']?.toString() ?? '');
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: GlassCard(
        padding: const EdgeInsets.all(14),
        child: Row(children: [
          Container(
            width: 38,
            height: 38,
            decoration: BoxDecoration(color: color.withValues(alpha: 0.12), borderRadius: BorderRadius.circular(11)),
            child: Icon(credit ? Icons.south_west : Icons.north_east, size: 18, color: color),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(
                (_typeLabels[h['type']] != null ? t(_typeLabels[h['type']]!) : h['type']?.toString() ?? '') +
                    (sub != 'AVAILABLE' ? ' · $sub' : ''),
                style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 13.5),
              ),
              if (when != null)
                Text('${when.toLocal()}'.substring(0, 16), style: TextStyle(color: muted, fontSize: 11.5)),
            ]),
          ),
          Text('${credit ? '+' : '−'}${major.toStringAsFixed(scale > 4 ? 6 : scale)}',
              style: TextStyle(color: color, fontWeight: FontWeight.w800)),
        ]),
      ),
    );
  }
}

double _pow10(int n) {
  var r = 1.0;
  for (var i = 0; i < n; i++) {
    r *= 10;
  }
  return r;
}
