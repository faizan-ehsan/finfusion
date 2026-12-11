import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:qr_flutter/qr_flutter.dart';

import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/payments_repo.dart';
import '../../core/providers.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';

/// `/pay/receive` — get paid (mobile screen 21).
///
/// ## The QR changes as you type
///
/// Entering an amount rewrites the code rather than showing it beside one. A
/// static code plus a written figure asks the payer to type the number
/// themselves, which is the step where a 50 becomes a 500 — and the whole point
/// of handing someone a code is that they do not have to.
///
/// ## What the code contains
///
/// A URL on this deployment's own origin, so scanning it in any camera app opens
/// the payment page. A bare `@tag` would only mean something to a FinFusion
/// scanner, which defeats showing it to a stranger.
class ReceiveScreen extends ConsumerStatefulWidget {
  const ReceiveScreen({super.key});
  @override
  ConsumerState<ReceiveScreen> createState() => _ReceiveScreenState();
}

class _ReceiveScreenState extends ConsumerState<ReceiveScreen> {
  final _amount = TextEditingController();
  String? _tag;
  String? _iban;
  String? _error;
  bool _loading = true;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _amount.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final repo = ref.read(paymentsRepoProvider);
    final api = ref.read(apiClientProvider);
    try {
      // `GET /profile` carries the @tag. It is the only endpoint that returns
      // your *own* — the tag can be set, checked for availability and resolved
      // for other people, but until P3.9 there was no way to read it back, and
      // the web version of this screen told everyone to pick a tag they had.
      final profile = await api.get('/profile');
      final iban = await repo.myIban().catchError((_) => <String, dynamic>{});
      if (!mounted) return;
      setState(() {
        _tag = profile['tag'] as String?;
        _iban = iban['iban'] as String?;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = apiErrorMessage(e);
        _loading = false;
      });
    }
  }

  String get _payload {
    final base = Uri.base.origin.contains('localhost') ? 'http://localhost:3000' : Uri.base.origin;
    final amount = _amount.text.trim();
    final handle = _tag == null ? '' : '@$_tag';
    return amount.isEmpty
        ? '$base/send?to=$handle'
        : '$base/send?to=$handle&amount=$amount';
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/pay')),
        title: Text(t('mp.rcv.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.7,
        child: SafeArea(
          child: _loading
              ? const Center(child: CircularProgressIndicator())
              : ListView(
                  padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
                  children: [
                    if (_error != null) ErrorBanner(_error!),
                    FadeInColumn(
                      children: [
                        GlassCard(
                          child: Column(
                            children: [
                              Container(
                                padding: const EdgeInsets.all(14),
                                decoration: BoxDecoration(
                                  // The quiet zone must be light whatever the
                                  // app theme is: a dark-on-dark code is not a
                                  // stylistic choice, it is an unscannable one.
                                  color: Colors.white,
                                  borderRadius: BorderRadius.circular(16),
                                ),
                                child: QrImageView(
                                  data: _payload,
                                  size: 220,
                                  backgroundColor: Colors.white,
                                  // Error correction M: enough redundancy to
                                  // survive a thumb over one corner without
                                  // making the modules too dense to read on a
                                  // cracked screen.
                                  errorCorrectionLevel: QrErrorCorrectLevel.M,
                                ),
                              ),
                              const SizedBox(height: 14),
                              // Forced LTR: in Urdu this read "preview@". It is
                              // the tag people copy down to pay you, so a
                              // mirrored one is not a cosmetic problem.
                              _tag == null
                                  ? Text(t('mp.rcv.noTag'),
                                      style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w700))
                                  : Directionality(
                                      textDirection: TextDirection.ltr,
                                      child: Text('@$_tag',
                                          style: const TextStyle(
                                              fontSize: 20, fontWeight: FontWeight.w700)),
                                    ),
                              const SizedBox(height: 2),
                              Text(
                                _amount.text.trim().isEmpty
                                    ? t('mp.rcv.scanAny')
                                    : t('mp.rcv.scanAmount', {'amount': _amount.text.trim()}),
                                style: TextStyle(fontSize: 12, color: muted),
                              ),
                            ],
                          ),
                        ),
                        const SizedBox(height: 20),

                        if (_tag == null)
                          GlassCard(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(t('mp.rcv.choose'), style: const TextStyle(fontWeight: FontWeight.w600)),
                                const SizedBox(height: 4),
                                Text(
                                  t('mp.rcv.chooseBody'),
                                  style: TextStyle(fontSize: 12, color: muted),
                                ),
                                const SizedBox(height: 12),
                                GradientButton(
                                  label: t('mp.rcv.pick'),
                                  onPressed: () => context.go('/profile'),
                                ),
                              ],
                            ),
                          )
                        else ...[
                          GlassField(
                            controller: _amount,
                            label: t('mp.rcv.ask'),
                            icon: Icons.attach_money_rounded,
                            keyboardType: const TextInputType.numberWithOptions(decimal: true),
                            onChanged: (_) => setState(() {}),
                          ),
                          const SizedBox(height: 6),
                          Text(
                            t('mp.rcv.askHint'),
                            style: TextStyle(fontSize: 11, color: muted),
                          ),
                          const SizedBox(height: 20),
                        ],

                        _CopyRow(label: t('mp.rcv.tag'), value: _tag == null ? '—' : '@$_tag'),
                        if (_iban != null) ...[
                          const SizedBox(height: 10),
                          _CopyRow(label: t('mp.rcv.iban'), value: _iban!, mono: true),
                          const SizedBox(height: 6),
                          Text(
                            t('mp.rcv.ibanHint'),
                            style: TextStyle(fontSize: 11, color: muted),
                          ),
                        ],
                      ],
                    ),
                  ],
                ),
        ),
      ),
    );
  }
}

class _CopyRow extends ConsumerWidget {
  const _CopyRow({required this.label, required this.value, this.mono = false});
  final String label, value;
  final bool mono;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.6);
    return GlassCard(
      padding: const EdgeInsets.fromLTRB(16, 12, 8, 12),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(label, style: TextStyle(fontSize: 11, color: muted)),
                const SizedBox(height: 2),
                // Every value this row can hold is an identifier — a @tag or an
                // IBAN — so none of them should ever mirror. The IBAN already
                // looked right by luck, because it starts with letters; the tag
                // did not, because it starts with a bidi-neutral `@`.
                Directionality(
                  textDirection: TextDirection.ltr,
                  child: Text(
                    value,
                    style: TextStyle(
                      fontWeight: FontWeight.w600,
                      fontFamily: mono ? 'monospace' : null,
                      // An IBAN is copied by eye as often as by button, and a
                      // proportional font makes 0/O and 1/l a guess.
                      letterSpacing: mono ? 0.4 : null,
                    ),
                  ),
                ),
              ],
            ),
          ),
          IconButton(
            icon: const Icon(Icons.copy_rounded, size: 18),
            tooltip: t('mp.rcv.copy'),
            onPressed: () async {
              await Clipboard.setData(ClipboardData(text: value));
              if (!context.mounted) return;
              ScaffoldMessenger.of(context)
                  .showSnackBar(SnackBar(content: Text(t('mp.rcv.copied', {'label': label})), duration: const Duration(seconds: 2)));
            },
          ),
        ],
      ),
    );
  }
}
