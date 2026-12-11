import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/api_client.dart';
import '../../core/growth_models.dart';
import '../../core/growth_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';
import 'grow_widgets.dart';

/// Screen 49 — statements: a monthly e-statement for a wallet (the current
/// month to date), the tax-year summary, and a proof-of-funds letter with a
/// reference anyone can check. Each is made from the ledger; the PDF itself is
/// downloaded from the web, where the browser can save it — the phone shows
/// what it says and the reference to quote.
class StatementsScreen extends ConsumerStatefulWidget {
  const StatementsScreen({super.key});
  @override
  ConsumerState<StatementsScreen> createState() => _StatementsScreenState();
}

class _StatementsScreenState extends ConsumerState<StatementsScreen> {
  String _tab = 'monthly';
  String _asset = 'PKR';
  String? _month;
  String? _year;
  final _purpose = TextEditingController();
  final _addressee = TextEditingController();
  bool _busy = false;
  String? _error;
  StatementDoc? _made;

  @override
  void dispose() {
    _purpose.dispose();
    _addressee.dispose();
    super.dispose();
  }

  Future<void> _make() async {
    setState(() {
      _busy = true;
      _error = null;
      _made = null;
    });
    try {
      final repo = ref.read(growthRepoProvider);
      final doc = switch (_tab) {
        'tax' => await repo.taxSummary(_asset, _year!),
        'pof' => await repo.proofOfFunds(_asset, purpose: _purpose.text.trim(), addressee: _addressee.text.trim()),
        _ => await repo.generate(_asset, _month!),
      };
      _made = doc;
      ref.invalidate(statementsProvider);
    } catch (e) {
      _error = apiErrorMessage(e);
    }
    if (mounted) setState(() => _busy = false);
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final list = ref.watch(statementsProvider);
    return GrowPage(
      title: t('g.st.title'),
      intro: t('g.st.intro'),
      onRefresh: () async => ref.invalidate(statementsProvider),
      children: asyncList<StatementList>(list, () => ref.invalidate(statementsProvider), (s) {
        _month ??= s.months.isNotEmpty ? s.months.first : null;
        _year ??= s.taxYears.isNotEmpty ? '${s.taxYears.first.year}' : null;
        final made = _made;
        return [
          SegmentedButton<String>(
            segments: [
              ButtonSegment(value: 'monthly', label: Text(t('g.st.monthly'))),
              ButtonSegment(value: 'tax', label: Text(t('g.st.tax'))),
              ButtonSegment(value: 'pof', label: Text(t('g.st.pof'))),
            ],
            selected: {_tab},
            onSelectionChanged: (v) => setState(() {
              _tab = v.first;
              _made = null;
              _error = null;
            }),
          ),
          const SizedBox(height: 12),
          DropdownButtonFormField<String>(
            initialValue: _asset,
            decoration: InputDecoration(labelText: t('g.st.wallet')),
            items: const ['PKR', 'USD', 'EUR', 'GBP', 'AED', 'SAR']
                .map((a) => DropdownMenuItem(value: a, child: Text(a)))
                .toList(),
            onChanged: (v) => setState(() => _asset = v ?? 'PKR'),
          ),
          const SizedBox(height: 10),
          if (_tab == 'monthly')
            DropdownButtonFormField<String>(
              initialValue: _month,
              decoration: InputDecoration(labelText: t('g.st.month')),
              items: [
                for (final (i, m) in s.months.indexed)
                  DropdownMenuItem(value: m, child: Text(i == 0 ? '$m · ${t('g.st.toDate')}' : m)),
              ],
              onChanged: (v) => setState(() => _month = v),
            ),
          if (_tab == 'tax')
            DropdownButtonFormField<String>(
              initialValue: _year,
              decoration: InputDecoration(labelText: t('g.st.year')),
              items: [for (final y in s.taxYears) DropdownMenuItem(value: '${y.year}', child: Text(y.label))],
              onChanged: (v) => setState(() => _year = v),
            ),
          if (_tab == 'pof') ...[
            GlassField(controller: _purpose, label: t('g.st.purpose')),
            const SizedBox(height: 8),
            GlassField(controller: _addressee, label: t('g.st.addressee')),
            const SizedBox(height: 6),
            Text(t('g.st.pofNote'), style: const TextStyle(fontSize: 12)),
          ],
          const SizedBox(height: 12),
          GradientButton(
            key: const Key('statement-make'),
            label: t(_tab == 'tax' ? 'g.st.taxPdf' : (_tab == 'pof' ? 'g.st.pofAction' : 'g.st.generate')),
            loading: _busy,
            onPressed: _make,
          ),
          if (_error != null) FormMessage(text: _error!, ok: false),
          if (made != null)
            Padding(
              padding: const EdgeInsets.only(top: 12),
              child: GlassCard(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(t('g.st.ready', {'name': made.fileName}), style: const TextStyle(fontWeight: FontWeight.w700)),
                  const SizedBox(height: 6),
                  if (made.kind == 'proof_of_funds' && made.verificationCode != null) ...[
                    Text('${t('g.st.pofRef')}: ${made.verificationCode}', textDirection: TextDirection.ltr),
                    TextButton.icon(
                      onPressed: () => Clipboard.setData(ClipboardData(text: made.verificationCode!)),
                      icon: const Icon(Icons.copy_rounded, size: 18),
                      label: Text(t('g.st.pofRef')),
                    ),
                  ] else
                    Text(t('g.st.summary', {
                      'opening': made.opening,
                      'moneyIn': made.moneyIn,
                      'moneyOut': made.moneyOut,
                      'closing': made.closing,
                      'asset': made.asset,
                      'lines': made.lines,
                    })),
                  const SizedBox(height: 6),
                  Text(t('g.st.onWeb'), style: const TextStyle(fontSize: 12)),
                ]),
              ),
            ),
          SectionLabel(t('g.st.documents')),
          if (s.data.isEmpty) EmptyState(icon: Icons.description_outlined, title: t('g.st.none'), body: t('g.st.noneHint')),
          for (final d in s.data)
            LineItem(
              icon: Icons.picture_as_pdf_outlined,
              title: '${t('g.st.kind.${d.kind}')} · ${d.asset} · ${d.period}',
              subtitle: '${shortDate(d.createdAt)}${d.verificationCode != null ? ' · ${d.verificationCode}' : ''}',
            ),
        ];
      }),
    );
  }
}
