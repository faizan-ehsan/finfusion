import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/merchant_models.dart';
import '../../core/merchant_repo.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';
import 'business_widgets.dart';

/// `/saved-businesses` — businesses the person has let charge them (M06, P6.11).
///
/// The phone's half of the web's Settings → Saved with businesses: every
/// business that may charge a wallet or card without the person present — a
/// subscription, an account top-up — and a way to stop each one at once. The
/// "charged you … using the method you saved" notice opens this, so seeing a
/// charge you did not expect and being able to end it are one tap apart.
class SavedBusinessesScreen extends ConsumerStatefulWidget {
  const SavedBusinessesScreen({super.key});

  @override
  ConsumerState<SavedBusinessesScreen> createState() => _SavedBusinessesScreenState();
}

class _SavedBusinessesScreenState extends ConsumerState<SavedBusinessesScreen> {
  String? _error;
  String? _busy;

  Future<void> _stop(SavedWithBusiness m) async {
    final t = ref.read(tProvider);
    final sure = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text(t('biz.saved.stopTitle', {'name': m.merchant.name})),
        content: Text(t('biz.saved.stopBody', {'name': m.merchant.name})),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: Text(t('action.cancel'))),
          DialogAction(key: const Key('confirm-stop'), danger: true, onPressed: () => Navigator.pop(c, true), label: t('biz.saved.stop')),
        ],
      ),
    );
    if (sure != true) return;
    setState(() {
      _busy = m.id;
      _error = null;
    });
    try {
      await ref.read(merchantRepoProvider).revokeMandate(m.id);
      ref.invalidate(mandatesProvider);
    } catch (e) {
      if (mounted) setState(() => _error = bizError(t, e));
    } finally {
      if (mounted) setState(() => _busy = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final rows = ref.watch(mandatesProvider);
    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/subscriptions')),
        title: Text(t('biz.saved.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.5,
        child: SafeArea(
          child: RefreshIndicator(
            onRefresh: () async => ref.invalidate(mandatesProvider),
            child: ListView(
              physics: const AlwaysScrollableScrollPhysics(),
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
              children: [
                Text(t('biz.saved.body'), style: TextStyle(fontSize: 13, color: muted)),
                const SizedBox(height: 14),
                if (_error != null) ...[ErrorBanner(_error!), const SizedBox(height: 10)],
                ...rows.when(
                  loading: () => [const Padding(padding: EdgeInsets.all(40), child: Center(child: CircularProgressIndicator()))],
                  error: (e, _) => [LoadFailed(message: bizError(t, e), onRetry: () => ref.invalidate(mandatesProvider))],
                  data: (list) => list.isEmpty
                      ? [EmptyState(icon: Icons.storefront_outlined, title: t('biz.saved.empty'), body: t('biz.saved.body'))]
                      : [
                          for (final m in list)
                            Card(
                              elevation: 0,
                              margin: const EdgeInsets.only(bottom: 8),
                              color: Theme.of(context).colorScheme.surface.withValues(alpha: 0.7),
                              child: ListTile(
                                key: Key('mandate-${m.id}'),
                                leading: Icon(m.method == 'wallet' ? Icons.account_balance_wallet_rounded : Icons.credit_card_rounded),
                                title: Text(m.merchant.name, style: const TextStyle(fontWeight: FontWeight.w700)),
                                subtitle: Text(
                                  '${m.method == 'wallet' ? t('biz.wallet') : t('biz.card', {'last4': m.card?.last4 ?? '????'})} · '
                                  '${t('biz.saved.since', {'date': fmtDate(context, m.createdAt)})}',
                                  style: TextStyle(fontSize: 12, color: muted),
                                ),
                                trailing: m.status == 'active'
                                    ? OutlinedButton(
                                        style: compactButton,
                                        onPressed: _busy == null ? () => _stop(m) : null,
                                        child: _busy == m.id
                                            ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                                            : Text(t('biz.saved.stop')),
                                      )
                                    : Chip(label: Text(t('biz.saved.stopped')), visualDensity: VisualDensity.compact),
                              ),
                            ),
                        ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
