import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/providers.dart';
import '../../theme/app_theme.dart';
import '../../widgets/common.dart';
import 'kyc_widgets.dart';

/// KYC step 3 — review & submit, then show the decision.
class KycReviewScreen extends ConsumerStatefulWidget {
  const KycReviewScreen({super.key});
  @override
  ConsumerState<KycReviewScreen> createState() => _KycReviewScreenState();
}

class _KycReviewScreenState extends ConsumerState<KycReviewScreen> {
  bool _busy = false;
  String? _error;
  String? _result;

  Future<void> _submit() async {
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
      final s = await api.post('/kyc/cases/${flow.caseId}/submit', body: {});
      if (mounted) setState(() => _result = s['status'] as String?);
    } catch (e) {
      setState(() => _error = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    if (_result != null) return _ResultView(status: _result!);
    return KycShell(
      step: 2,
      icon: Icons.fact_check_outlined,
      title: t('acc.kyc.reviewTitle'),
      desc: t('acc.kyc.reviewDesc'),
      onBack: () => context.go('/kyc/liveness'),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        const KycSuccessRow('acc.kyc.docOk'),
        const SizedBox(height: 8),
        const KycSuccessRow('acc.kyc.liveOk'),
        if (_error != null) ...[
          const SizedBox(height: 12),
          Text(_error!, textAlign: TextAlign.center, style: TextStyle(color: Theme.of(context).colorScheme.error, fontSize: 13)),
        ],
        const SizedBox(height: 16),
        FilledButton(
          onPressed: _busy ? null : _submit,
          child: _busy
              ? const SizedBox(height: 20, width: 20, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
              : Text(t('acc.kyc.submit')),
        ),
      ]),
    );
  }
}

class _ResultView extends ConsumerWidget {
  const _ResultView({required this.status});
  final String status;
  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final approved = status == 'approved';
    return Scaffold(
      appBar: AppBar(automaticallyImplyLeading: false, actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)]),
      body: SafeArea(
        child: Center(
          child: Padding(
            padding: const EdgeInsets.all(24),
            child: Column(mainAxisSize: MainAxisSize.min, children: [
              Container(
                width: 84,
                height: 84,
                decoration: BoxDecoration(
                  color: (approved ? FF.success : FF.accent).withValues(alpha: 0.12),
                  borderRadius: BorderRadius.circular(24),
                ),
                child: Icon(approved ? Icons.verified : Icons.hourglass_top, color: approved ? FF.success : FF.accent, size: 42),
              ),
              const SizedBox(height: 20),
              Text(approved ? t('acc.kyc.verified') : t('acc.kyc.submitted'),
                  textAlign: TextAlign.center, style: const TextStyle(fontSize: 22, fontWeight: FontWeight.w800, letterSpacing: -0.4)),
              const SizedBox(height: 8),
              Text(
                approved ? t('acc.kyc.verifiedBody') : t('acc.kyc.submittedBody'),
                textAlign: TextAlign.center,
                style: TextStyle(color: muted, height: 1.5),
              ),
              const SizedBox(height: 28),
              SizedBox(
                width: double.infinity,
                child: FilledButton(onPressed: () => context.go('/home'), child: Text(t('acc.kyc.toApp'))),
              ),
            ]),
          ),
        ),
      ),
    );
  }
}
