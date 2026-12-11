import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/account_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import 'settings_widgets.dart';

const _order = ['tier0', 'tier1', 'tier2'];

/// Mobile #95 — verification & limits: the level held, what each level
/// allows, a case in review, and the way up.
class VerificationScreen extends ConsumerStatefulWidget {
  const VerificationScreen({super.key});
  @override
  ConsumerState<VerificationScreen> createState() => _VerificationScreenState();
}

class _VerificationScreenState extends ConsumerState<VerificationScreen> {
  List<Map<String, dynamic>>? _tiers;
  List<Map<String, dynamic>>? _cases;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final repo = ref.read(accountRepoProvider);
    try {
      final r = await Future.wait([repo.tiers(), repo.kycCases()]);
      if (mounted) {
        setState(() {
          _tiers = r[0];
          _cases = r[1];
          _error = null;
        });
      }
    } catch (_) {
      if (mounted) setState(() => _error = ref.read(tProvider)('acc.sec.failed'));
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final personal = (_cases ?? []).where((c) => c['type'] == 'personal');
    final approved = personal.where((c) => c['status'] == 'approved').map((c) => c['targetTier']).toSet();
    final current = _order.reversed.firstWhere((x) => x == 'tier0' || approved.contains(x), orElse: () => 'tier0');
    final pending = personal.where((c) => c['status'] == 'in_review').firstOrNull;
    String usd(Object? minor) => '\$${((minor as num? ?? 0) / 100).round()}';
    return SettingsScaffold(
      title: t('acc.ver.title'),
      onRefresh: _load,
      children: [
        if (_error != null) ErrorBanner(_error!),
        GlassCard(
          child: Row(children: [
            const Icon(Icons.verified_outlined, size: 30),
            const SizedBox(width: 12),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(t('acc.ver.current'), style: TextStyle(color: muted, fontSize: 12)),
                Text(t('acc.tier.$current'), style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w800)),
              ]),
            ),
            if (pending != null) StatusPill(label: t('acc.ver.inReview'), on: false),
          ]),
        ),
        const SizedBox(height: 14),
        if (_tiers == null) const LinearProgressIndicator(),
        for (final tier in (_tiers ?? []).where((x) => _order.contains(x['tier'])))
          SettingsSection(
            icon: _order.indexOf(tier['tier'] as String) <= _order.indexOf(current) ? Icons.check_circle : Icons.lock_outline,
            title: t('acc.tier.${tier['tier']}'),
            trailing: tier['tier'] == current ? StatusPill(label: t('acc.ver.current'), on: true) : null,
            child: Column(children: [
                _row(t('acc.ver.daily'), (tier['dailyTransferMinor'] as num? ?? 0) > 0 ? usd(tier['dailyTransferMinor']) : t('acc.ver.none')),
                _row(t('acc.ver.monthly'), (tier['monthlyTransferMinor'] as num? ?? 0) > 0 ? usd(tier['monthlyTransferMinor']) : t('acc.ver.none')),
                _row(t('acc.ver.balance'), usd(tier['maxWalletBalanceMinor'])),
              ]),
          ),
        Text(t('acc.ver.note'), style: TextStyle(color: muted, fontSize: 12)),
        const SizedBox(height: 16),
        if (current != 'tier2' && pending == null)
          GradientButton(label: t('acc.ver.upgrade'), onPressed: () => context.go('/kyc/document')),
      ],
    );
  }

  Widget _row(String label, String value) => Padding(
        padding: const EdgeInsets.symmetric(vertical: 3),
        child: Row(children: [
          Expanded(child: Text(label)),
          Text(value, textDirection: TextDirection.ltr, style: const TextStyle(fontWeight: FontWeight.w700)),
        ]),
      );
}
