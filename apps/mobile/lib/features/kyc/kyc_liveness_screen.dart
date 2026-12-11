import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/providers.dart';
import 'kyc_widgets.dart';

/// KYC step 2 — selfie liveness check.
class KycLivenessScreen extends ConsumerStatefulWidget {
  const KycLivenessScreen({super.key});
  @override
  ConsumerState<KycLivenessScreen> createState() => _KycLivenessScreenState();
}

class _KycLivenessScreenState extends ConsumerState<KycLivenessScreen> {
  bool _busy = false;
  String? _error;

  Future<void> _run() async {
    final flow = ref.read(kycFlowProvider);
    if (flow.caseId == null) {
      context.go('/kyc/document');
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final api = ref.read(apiClientProvider);
      final l = await api.post('/kyc/cases/${flow.caseId}/liveness',
          body: {'selfieKey': 'mobile-selfie-${DateTime.now().microsecondsSinceEpoch}'});
      final ok = l['passed'] == true;
      ref.read(kycFlowProvider.notifier).state = flow.copyWith(liveOk: ok);
      if (!ok) setState(() => _error = ref.read(tProvider)('acc.kyc.liveFailed'));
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
    final liveOk = ref.watch(kycFlowProvider).liveOk;
    return KycShell(
      step: 1,
      icon: Icons.face_outlined,
      title: t('acc.kyc.liveTitle'),
      desc: t('acc.kyc.liveDesc'),
      onBack: () => context.go('/kyc/document'),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        if (liveOk)
          const KycSuccessRow('acc.kyc.liveOk')
        else
          OutlinedButton.icon(
            onPressed: _busy ? null : _run,
            icon: _busy
                ? const SizedBox(height: 18, width: 18, child: CircularProgressIndicator(strokeWidth: 2))
                : const Icon(Icons.face_retouching_natural_outlined),
            label: Text(_error != null ? t('acc.kyc.retry') : t('acc.kyc.start')),
          ),
        if (_error != null) ...[
          const SizedBox(height: 12),
          Text(_error!, textAlign: TextAlign.center, style: TextStyle(color: Theme.of(context).colorScheme.error, fontSize: 13)),
        ],
        const SizedBox(height: 12),
        FilledButton(
          onPressed: liveOk ? () => context.go('/kyc/review') : null,
          child: Text(t('acc.kyc.continue')),
        ),
      ]),
    );
  }
}
