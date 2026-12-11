import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/growth_models.dart';
import '../../core/growth_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../core/payments_repo.dart' show newIdempotencyKey;
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';
import 'grow_charts.dart';
import 'grow_widgets.dart';

/// Screen 44 — the rewards hub: points and what they are worth, redeeming
/// them (from 500), a promo code, what each programme has paid, the campaigns
/// running now, and the history.
class RewardsScreen extends ConsumerStatefulWidget {
  const RewardsScreen({super.key});
  @override
  ConsumerState<RewardsScreen> createState() => _RewardsScreenState();
}

class _RewardsScreenState extends ConsumerState<RewardsScreen> {
  final _points = TextEditingController();
  final _promo = TextEditingController();
  String? _redeemKey;
  String? _promoKey;
  bool _busy = false;
  (String, bool)? _msg;
  (String, bool)? _promoMsg;

  @override
  void dispose() {
    _points.dispose();
    _promo.dispose();
    super.dispose();
  }

  void _refresh() {
    ref
      ..invalidate(rewardsHubProvider)
      ..invalidate(grantsProvider)
      ..invalidate(pointsProvider)
      ..invalidate(rewardsSeriesProvider(30));
  }

  Future<void> _redeem(Translator t) async {
    final n = int.tryParse(_points.text.trim()) ?? 0;
    _redeemKey ??= newIdempotencyKey('redeem');
    setState(() {
      _busy = true;
      _msg = null;
    });
    try {
      final r = await ref.read(growthRepoProvider).redeem(n, idempotencyKey: _redeemKey!);
      _redeemKey = null;
      _points.clear();
      _msg = (t('g.rw.redeemed', {'points': r.points.abs(), 'value': r.value}), true);
      _refresh();
    } catch (e) {
      _msg = (apiErrorMessage(e), false);
    }
    if (mounted) setState(() => _busy = false);
  }

  Future<void> _redeemPromo(Translator t) async {
    _promoKey ??= newIdempotencyKey('promo');
    setState(() {
      _busy = true;
      _promoMsg = null;
    });
    try {
      final g = await ref.read(growthRepoProvider).redeemPromo(_promo.text.trim().toUpperCase(), idempotencyKey: _promoKey!);
      _promoKey = null;
      _promo.clear();
      _promoMsg = (t('g.promo.applied', {'amount': g.amount}), true);
      _refresh();
    } catch (e) {
      _promoKey = null;
      _promoMsg = (apiErrorMessage(e), false);
    }
    if (mounted) setState(() => _busy = false);
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final hub = ref.watch(rewardsHubProvider);
    final grants = ref.watch(grantsProvider);
    final history = ref.watch(pointsProvider);
    // M07 §3: rewards "live" — read again every half minute while open.
    return PeriodicRefresh(
      refresh: _refresh,
      child: GrowPage(
      title: t('g.rw.title'),
      intro: t('g.rw.intro'),
      onRefresh: () async => _refresh(),
      children: [
        ...asyncList<RewardsHub>(hub, _refresh, (h) => [
              GlassCard(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(t('g.rw.points')),
                  Text('${h.points.balance}', style: const TextStyle(fontSize: 32, fontWeight: FontWeight.w800)),
                  Text(t('g.rw.worth', {'value': h.points.value})),
                  const SizedBox(height: 6),
                  Text(t('g.rw.rule'), style: const TextStyle(fontSize: 12)),
                  if (!h.points.redeemable) ...[
                    const SizedBox(height: 10),
                    ProgressLine(
                        value: h.points.balance.toDouble(),
                        max: h.points.minRedeem.toDouble(),
                        label: t('g.rw.toRedeem', {'min': h.points.minRedeem})),
                    const SizedBox(height: 4),
                    Text(t('g.rw.toRedeem', {'min': h.points.minRedeem}), style: const TextStyle(fontSize: 12)),
                  ],
                ]),
              ),
              if (h.points.redeemable) ...[
                SectionLabel(t('g.rw.redeem')),
                GlassField(
                  controller: _points,
                  label: t('g.rw.pointsToRedeem'),
                  keyboardType: TextInputType.number,
                  ltr: true,
                  onChanged: (_) => setState(() {}),
                ),
                const SizedBox(height: 10),
                GradientButton(
                  label: t('g.rw.redeemAction', {'value': ((int.tryParse(_points.text) ?? 0) / 10).toStringAsFixed(2)}),
                  loading: _busy,
                  onPressed: (int.tryParse(_points.text) ?? 0) >= h.points.minRedeem &&
                          (int.tryParse(_points.text) ?? 0) <= h.points.balance
                      ? () => _redeem(t)
                      : null,
                ),
                if (_msg != null) FormMessage(text: _msg!.$1, ok: _msg!.$2),
              ],
              SectionLabel(t('g.rw.history')),
              TwoUp(StatTile(label: t('g.rw.earned.cashback'), value: pkr(h.earned.cashback)),
                  StatTile(label: t('g.rw.earned.referrals'), value: pkr(h.earned.referrals))),
              TwoUp(StatTile(label: t('g.rw.earned.promo'), value: pkr(h.earned.promo)),
                  StatTile(label: t('g.rw.earned.missions'), value: pkr(h.earned.missions))),
              const RewardsChart(),
              LineItem(
                  icon: Icons.emoji_events_outlined,
                  title: t('g.rw.missions'),
                  trailing: const Icon(Icons.chevron_right_rounded),
                  onTap: () => context.go('/rewards/missions')),
              LineItem(
                  icon: Icons.group_add_outlined,
                  title: t('g.rw.referrals'),
                  trailing: const Icon(Icons.chevron_right_rounded),
                  onTap: () => context.go('/referrals')),
              SectionLabel(t('g.rw.campaigns')),
              if (h.campaigns.isEmpty) Text(t('g.rw.noCampaigns')),
              for (final c in h.campaigns)
                LineItem(
                  icon: Icons.card_giftcard_rounded,
                  title: c.name,
                  subtitle: c.kind == 'cashback' && c.percent != null
                      ? t('g.rw.cashbackRule', {
                          'percent': c.percent,
                          'max': c.maxPerGrant ?? '—',
                          'category': c.category != null ? t('g.cat.${c.category}') : t('g.all'),
                        })
                      : c.description,
                ),
            ]),
        SectionLabel(t('g.promo.title')),
        GlassField(controller: _promo, label: t('g.promo.code'), ltr: true, onChanged: (_) => setState(() {})),
        const SizedBox(height: 6),
        Text(t('g.promo.limits'), style: const TextStyle(fontSize: 12)),
        const SizedBox(height: 10),
        GradientButton(
          label: t('g.promo.redeem'),
          loading: _busy,
          onPressed: _promo.text.trim().length >= 3 ? () => _redeemPromo(t) : null,
        ),
        if (_promoMsg != null) FormMessage(text: _promoMsg!.$1, ok: _promoMsg!.$2),
        SectionLabel(t('g.rw.grants')),
        ...asyncList<List<RewardGrant>>(grants, _refresh, (rows) => [
              if (rows.isEmpty) EmptyState(icon: Icons.card_giftcard_rounded, title: t('g.rw.noGrants'), body: t('g.rw.noGrantsHint')),
              for (final g in rows)
                LineItem(
                  title: t('g.grant.${g.kind}'),
                  subtitle: '${g.description} · ${shortDate(g.createdAt)}',
                  trailing: Text('+${pkr(g.amount)}', style: TextStyle(color: Colors.green.shade600, fontWeight: FontWeight.w700)),
                ),
            ]),
        SectionLabel(t('g.rw.pointsHistory')),
        ...asyncList<List<PointsEntry>>(history, _refresh, (rows) => [
              if (rows.isEmpty) EmptyState(icon: Icons.auto_awesome_rounded, title: t('g.rw.noPoints'), body: t('g.rw.rule')),
              for (final p in rows)
                LineItem(
                  title: t(p.kind == 'earn' ? 'g.rw.earn' : 'g.rw.spend'),
                  subtitle: '${p.description} · ${shortDate(p.createdAt)}',
                  trailing: Text(p.points > 0 ? '+${p.points}' : '${p.points}', style: const TextStyle(fontWeight: FontWeight.w700)),
                ),
            ]),
      ],
    ),
    );
  }
}
