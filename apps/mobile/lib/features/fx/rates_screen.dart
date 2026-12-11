import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/providers.dart';
import '../../theme/app_theme.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';

class RatesScreen extends ConsumerStatefulWidget {
  const RatesScreen({super.key});
  @override
  ConsumerState<RatesScreen> createState() => _RatesScreenState();
}

class _RatesScreenState extends ConsumerState<RatesScreen> {
  String _base = 'USD';
  List<Map<String, dynamic>>? _rows;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final api = ref.read(apiClientProvider);
      final r = await api.get('/fx/rate-board?base=$_base');
      if (mounted) {
        setState(() => _rows =
            ((r['data'] as List?) ?? []).map((e) => Map<String, dynamic>.from(e as Map)).toList());
      }
    } catch (_) {
      if (mounted) setState(() => _rows = []);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final primary = Theme.of(context).colorScheme.primary;
    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/convert')),
        title: Text(t('mfx.rt.title')),
        backgroundColor: Colors.transparent,
        actions: [
          IconButton(tooltip: t('mfx.rt.refresh'), icon: const Icon(Icons.refresh), onPressed: _load),
          const LanguageToggle(),
          const ThemeToggle(),
          const SizedBox(width: 8),
        ],
      ),
      body: AuroraBackground(
        child: SafeArea(
          child: Column(children: [
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 8),
              child: Row(children: ['USD', 'EUR', 'PKR', 'BTC'].map((b) {
                final active = b == _base;
                return Padding(
                  padding: const EdgeInsetsDirectional.only(end: 8),
                  child: GestureDetector(
                    onTap: () { setState(() { _base = b; _rows = null; }); _load(); },
                    child: Container(
                      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 7),
                      decoration: BoxDecoration(
                        color: active ? primary : Colors.transparent,
                        borderRadius: BorderRadius.circular(999),
                        border: Border.all(color: active ? primary : Theme.of(context).dividerColor),
                      ),
                      child: Text(b, style: TextStyle(color: active ? Colors.white : muted, fontWeight: FontWeight.w700, fontSize: 13)),
                    ),
                  ),
                );
              }).toList()),
            ),
            Expanded(
              child: _rows == null
                  ? const Center(child: CircularProgressIndicator())
                  : ListView(
                      padding: const EdgeInsets.fromLTRB(20, 8, 20, 24),
                      children: _rows!.map((r) => _RateTile(r: r, base: _base, muted: muted)).toList(),
                    ),
            ),
          ]),
        ),
      ),
    );
  }
}

class _RateTile extends ConsumerWidget {
  const _RateTile({required this.r, required this.base, this.muted});
  final Map<String, dynamic> r;
  final String base;
  final Color? muted;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final change = (r['changePct'] as num?)?.toDouble() ?? 0;
    final up = change >= 0;
    final color = up ? FF.success : FF.danger;
    final spark = ((r['spark'] as List?) ?? []).map((e) => (e as num).toDouble()).toList();
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: GlassCard(
        padding: const EdgeInsets.all(14),
        child: Row(children: [
          SizedBox(
            width: 74,
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text('${r['from']}/$base', textDirection: TextDirection.ltr, style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 13)),
              Text(t('mfx.rt.spread', {'percent': ((r['spreadBps'] as num?)?.toDouble() ?? 0) / 100}), style: TextStyle(color: muted, fontSize: 10.5)),
            ]),
          ),
          Expanded(child: SizedBox(height: 30, child: CustomPaint(painter: _SparkPainter(spark, color)))),
          const SizedBox(width: 10),
          Column(crossAxisAlignment: CrossAxisAlignment.end, children: [
            Text(double.tryParse(r['rate']?.toString() ?? '')?.toStringAsFixed(4) ?? '${r['rate']}',
                style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 14)),
            Text('${up ? '+' : ''}${change.toStringAsFixed(2)}%', style: TextStyle(color: color, fontWeight: FontWeight.w700, fontSize: 12)),
          ]),
        ]),
      ),
    );
  }
}

class _SparkPainter extends CustomPainter {
  _SparkPainter(this.points, this.color);
  final List<double> points;
  final Color color;
  @override
  void paint(Canvas canvas, Size size) {
    if (points.length < 2) return;
    final min = points.reduce((a, b) => a < b ? a : b);
    final max = points.reduce((a, b) => a > b ? a : b);
    final range = (max - min) == 0 ? 1 : (max - min);
    final path = Path();
    for (var i = 0; i < points.length; i++) {
      final x = i / (points.length - 1) * size.width;
      final y = size.height - ((points[i] - min) / range) * size.height;
      if (i == 0) {
        path.moveTo(x, y);
      } else {
        path.lineTo(x, y);
      }
    }
    canvas.drawPath(path, Paint()..color = color..style = PaintingStyle.stroke..strokeWidth = 1.5..strokeCap = StrokeCap.round..strokeJoin = StrokeJoin.round);
  }

  @override
  bool shouldRepaint(covariant _SparkPainter old) => old.points != points;
}
