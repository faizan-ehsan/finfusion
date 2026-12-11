import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/providers.dart';
import 'kyc_widgets.dart';

/// KYC step 1 — document capture. Creates the case (if needed) and uploads the
/// ID document; the sim checks image quality.
class KycDocumentScreen extends ConsumerStatefulWidget {
  const KycDocumentScreen({super.key});
  @override
  ConsumerState<KycDocumentScreen> createState() => _KycDocumentScreenState();
}

class _KycDocumentScreenState extends ConsumerState<KycDocumentScreen> {
  bool _busy = false;
  String? _error;

  ApiClient get _api => ref.read(apiClientProvider);

  Future<String?> _ensureCase() async {
    final flow = ref.read(kycFlowProvider);
    if (flow.caseId != null) return flow.caseId;
    final c = await _api.post('/kyc/cases', body: {'targetTier': 'tier1', 'type': 'personal'});
    final id = c['id'] as String;
    ref.read(kycFlowProvider.notifier).state = flow.copyWith(caseId: id);
    return id;
  }

  Future<void> _upload() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final id = await _ensureCase();
      final d = await _api.post('/kyc/cases/$id/documents',
          body: {'docType': 'cnic_or_passport', 'storageKey': 'mobile-${DateTime.now().microsecondsSinceEpoch}'});
      final ok = d['qualityOk'] == true;
      ref.read(kycFlowProvider.notifier).state = ref.read(kycFlowProvider).copyWith(docOk: ok);
      if (!ok) setState(() => _error = ref.read(tProvider)('acc.kyc.blurry'));
      if (mounted) setState(() {});
    } catch (e) {
      setState(() => _error = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final docOk = ref.watch(kycFlowProvider).docOk;
    return KycShell(
      step: 0,
      icon: Icons.description_outlined,
      title: t('acc.kyc.docTitle'),
      desc: t('acc.kyc.docDesc'),
      onBack: () => context.go('/home'),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        if (docOk)
          const KycSuccessRow('acc.kyc.docOk')
        else
          OutlinedButton.icon(
            onPressed: _busy ? null : _upload,
            icon: _busy
                ? const SizedBox(height: 18, width: 18, child: CircularProgressIndicator(strokeWidth: 2))
                : const Icon(Icons.upload_file_outlined),
            label: Text(_error != null ? t('acc.kyc.recapture') : t('acc.kyc.upload')),
          ),
        if (_error != null) ...[const SizedBox(height: 12), _ErrorText(_error!)],
        const SizedBox(height: 12),
        FilledButton(
          onPressed: docOk ? () => context.go('/kyc/liveness') : null,
          child: Text(t('acc.kyc.continue')),
        ),
      ]),
    );
  }
}

class _ErrorText extends StatelessWidget {
  const _ErrorText(this.text);
  final String text;
  @override
  Widget build(BuildContext context) {
    return Text(text, textAlign: TextAlign.center, style: TextStyle(color: Theme.of(context).colorScheme.error, fontSize: 13));
  }
}
