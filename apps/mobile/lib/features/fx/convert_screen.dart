import 'dart:async';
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

class ConvertScreen extends ConsumerStatefulWidget {
  const ConvertScreen({super.key});
  @override
  ConsumerState<ConvertScreen> createState() => _ConvertScreenState();
}

class _ConvertScreenState extends ConsumerState<ConvertScreen> {
  final _amount = TextEditingController(text: '100');
  String _from = 'USD';
  String _to = 'PKR';
  Map<String, dynamic>? _quote;
  Map<String, dynamic>? _result;
  int _secondsLeft = 0;
  Timer? _timer;
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _timer?.cancel();
    _amount.dispose();
    super.dispose();
  }

  void _startCountdown() {
    _timer?.cancel();
    _timer = Timer.periodic(const Duration(milliseconds: 250), (_) {
      final exp = DateTime.tryParse(_quote?['expiresAt']?.toString() ?? '');
      final left = exp == null ? 0 : exp.difference(DateTime.now()).inSeconds;
      if (mounted) setState(() => _secondsLeft = left.clamp(0, 60));
      if (left <= 0) _timer?.cancel();
    });
  }

  Future<void> _getQuote() async {
    setState(() { _busy = true; _error = null; _quote = null; });
    try {
      final api = ref.read(apiClientProvider);
      final q = await api.post('/fx/quote',
          body: {'fromAsset': _from, 'toAsset': _to, 'amount': _amount.text.trim()});
      setState(() => _quote = q);
      _startCountdown();
    } catch (e) {
      setState(() => _error = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _convert() async {
    final q = _quote;
    if (q == null) return;
    setState(() { _busy = true; _error = null; });
    try {
      final api = ref.read(apiClientProvider);
      final r = await api.post('/fx/convert',
          body: {'quoteId': q['id']},
          headers: {'idempotency-key': 'mob-convert-${q['id']}'});
      setState(() { _result = r; _quote = null; });
      ref.invalidate(walletsProvider);
    } catch (e) {
      setState(() { _error = apiErrorMessage(e); _quote = null; });
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final wallets = ref.watch(walletsProvider).value?.wallets ?? [];
    final assets = wallets.map((w) => w.asset).toList();
    if (assets.isEmpty) assets.addAll(['USD', 'PKR']);
    final fromWallet = wallets.where((w) => w.asset == _from).firstOrNull;

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/wallets')),
        title: Text(t('mfx.cv.title')),
        backgroundColor: Colors.transparent,
        actions: [
          IconButton(
            icon: const Icon(Icons.show_chart),
            tooltip: t('mfx.cv.rates'),
            onPressed: () => context.go('/fx/rates'),
          ),
          const LanguageToggle(),
          const ThemeToggle(),
          const SizedBox(width: 8),
        ],
      ),
      body: AuroraBackground(
        child: SafeArea(
          child: Center(
            child: SingleChildScrollView(
              padding: const EdgeInsets.all(20),
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 440),
                child: _result != null ? _receipt(muted) : _form(assets, fromWallet, muted),
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _receipt(Color? muted) {
    final t = ref.read(tProvider);
    final r = _result!;
    final from = Map<String, dynamic>.from(r['from'] as Map);
    final to = Map<String, dynamic>.from(r['to'] as Map);
    final fee = Map<String, dynamic>.from(r['fee'] as Map);
    return FadeInColumn(children: [
      const Center(
        child: Icon(Icons.check_circle, color: FF.success, size: 64),
      ),
      const SizedBox(height: 14),
      Center(child: Text(t('mfx.cv.done'), style: const TextStyle(fontSize: 22, fontWeight: FontWeight.w800))),
      const SizedBox(height: 6),
      Center(
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: Text('${from['amount']} ${from['asset']} → ${to['amount']} ${to['asset']}',
              style: TextStyle(color: muted)),
        ),
      ),
      Center(
        child: Text(t('mfx.cv.fee', {'amount': fee['amount'], 'asset': fee['asset']}), style: TextStyle(color: muted, fontSize: 12)),
      ),
      const SizedBox(height: 22),
      GradientButton(label: t('mfx.cv.again'), onPressed: () => setState(() => _result = null)),
      const SizedBox(height: 8),
      Center(
        child: TextButton(
          onPressed: () => context.go('/wallets'),
          child: Text(t('mfx.cv.viewWallets'), style: const TextStyle(fontWeight: FontWeight.w700)),
        ),
      ),
    ]);
  }

  Widget _form(List<String> assets, WalletInfo? fromWallet, Color? muted) {
    final t = ref.read(tProvider);
    final q = _quote;
    final active = q != null && _secondsLeft > 0;
    return FadeInColumn(children: [
      GradientTitle(t('mfx.cv.title'), fontSize: 28),
      const SizedBox(height: 4),
      Text(t('mfx.cv.subtitle'), style: TextStyle(color: muted, fontSize: 13.5)),
      const SizedBox(height: 18),
      GlassCard(
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Text(t('mfx.cv.from'), style: TextStyle(color: muted, fontSize: 11, fontWeight: FontWeight.w800, letterSpacing: 1)),
          const SizedBox(height: 8),
          Row(children: [
            _assetDropdown(assets, _from, (v) => setState(() { _from = v; _quote = null; })),
            const SizedBox(width: 10),
            Expanded(
              child: TextField(
                controller: _amount,
                keyboardType: const TextInputType.numberWithOptions(decimal: true),
                textAlign: TextAlign.end,
                textDirection: TextDirection.ltr,
                style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w800),
                onChanged: (_) => setState(() => _quote = null),
                decoration: const InputDecoration(hintText: '0.00'),
              ),
            ),
          ]),
          if (fromWallet != null)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Text(t('mfx.cv.balance', {'amount': fromWallet.available, 'asset': _from}),
                  textAlign: TextAlign.end, style: TextStyle(color: muted, fontSize: 12)),
            ),
          const SizedBox(height: 10),
          Center(
            child: IconButton(
              tooltip: t('mfx.cv.swap'),
              onPressed: () => setState(() { final swap = _from; _from = _to; _to = swap; _quote = null; }),
              icon: const Icon(Icons.swap_vert),
              style: IconButton.styleFrom(backgroundColor: Theme.of(context).colorScheme.primary.withValues(alpha: 0.1)),
            ),
          ),
          const SizedBox(height: 10),
          Text(t('mfx.cv.to'), style: TextStyle(color: muted, fontSize: 11, fontWeight: FontWeight.w800, letterSpacing: 1)),
          const SizedBox(height: 8),
          _assetDropdown(assets.where((a) => a != _from).toList(), _to, (v) => setState(() { _to = v; _quote = null; })),

          if (active) ...[
            const SizedBox(height: 14),
            Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: Theme.of(context).colorScheme.primary.withValues(alpha: 0.06),
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: Theme.of(context).colorScheme.primary.withValues(alpha: 0.25)),
              ),
              child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
                  Flexible(
                    child: Text(t('mfx.cv.receive', {'amount': q['netToAmount'], 'asset': _to}),
                        style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 14)),
                  ),
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                    decoration: BoxDecoration(
                      color: Theme.of(context).colorScheme.primary.withValues(alpha: 0.12),
                      borderRadius: BorderRadius.circular(999),
                    ),
                    child: Text(t('mfx.cv.seconds', {'n': _secondsLeft}),
                        style: TextStyle(color: Theme.of(context).colorScheme.primary, fontWeight: FontWeight.w800, fontSize: 12)),
                  ),
                ]),
                const SizedBox(height: 8),
                ClipRRect(
                  borderRadius: BorderRadius.circular(4),
                  child: LinearProgressIndicator(
                    value: _secondsLeft / ((q['ttlSeconds'] as num?)?.toDouble() ?? 30),
                    minHeight: 5,
                    backgroundColor: Theme.of(context).dividerColor,
                  ),
                ),
                const SizedBox(height: 8),
                Text(t('mfx.cv.rateLine', {
                  'rate': double.tryParse(q['rate']?.toString() ?? '')?.toStringAsFixed(6) ?? q['rate'],
                  'fee': q['fee'],
                  'asset': _to,
                }),
                    style: TextStyle(color: muted, fontSize: 12)),
              ]),
            ),
          ],
          if (q != null && _secondsLeft <= 0)
            Padding(
              padding: const EdgeInsets.only(top: 12),
              child: Text(t('mfx.cv.expired'), style: const TextStyle(color: FF.accent, fontSize: 13)),
            ),
          if (_error != null) ErrorBanner(_error!),
          const SizedBox(height: 16),
          if (!active)
            GradientButton(label: t('mfx.cv.get'), loading: _busy, onPressed: _getQuote)
          else
            GradientButton(label: t('mfx.cv.confirm', {'amount': q['netToAmount'], 'asset': _to}), loading: _busy, onPressed: _convert),
        ]),
      ),
    ]);
  }

  Widget _assetDropdown(List<String> assets, String value, ValueChanged<String> onChanged) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 12),
      decoration: BoxDecoration(
        border: Border.all(color: Theme.of(context).dividerColor),
        borderRadius: BorderRadius.circular(12),
      ),
      child: DropdownButtonHideUnderline(
        child: DropdownButton<String>(
          value: assets.contains(value) ? value : assets.first,
          items: assets.map((a) => DropdownMenuItem(value: a, child: Text(a, style: const TextStyle(fontWeight: FontWeight.w700)))).toList(),
          onChanged: (v) { if (v != null) onChanged(v); },
        ),
      ),
    );
  }
}
