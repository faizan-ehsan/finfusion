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

/// Screen 46 — referrals: the code and link, the three tiers, what has been
/// earned, the friends invited and whether each qualified, and a friend's
/// code for someone who was invited.
class ReferralsScreen extends ConsumerStatefulWidget {
  const ReferralsScreen({super.key});
  @override
  ConsumerState<ReferralsScreen> createState() => _ReferralsScreenState();
}

class _ReferralsScreenState extends ConsumerState<ReferralsScreen> {
  final _code = TextEditingController();
  bool _busy = false;
  (String, bool)? _msg;

  @override
  void dispose() {
    _code.dispose();
    super.dispose();
  }

  Future<void> _apply(Translator t) async {
    setState(() {
      _busy = true;
      _msg = null;
    });
    try {
      await ref.read(growthRepoProvider).applyReferral(_code.text.trim().toUpperCase());
      _code.clear();
      _msg = (t('g.ref.applied'), true);
      ref.invalidate(referralsProvider);
    } catch (e) {
      _msg = (apiErrorMessage(e), false);
    }
    if (mounted) setState(() => _busy = false);
  }

  Future<void> _copy(Translator t, String value) async {
    await Clipboard.setData(ClipboardData(text: value));
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(t('g.copied'))));
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final r = ref.watch(referralsProvider);
    return GrowPage(
      title: t('g.ref.title'),
      back: '/rewards',
      intro: t('g.ref.intro'),
      onRefresh: () async => ref.invalidate(referralsProvider),
      children: asyncList<ReferralOverview>(r, () => ref.invalidate(referralsProvider), (o) => [
            GlassCard(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(t('g.ref.yourCode')),
                Text(o.code, textDirection: TextDirection.ltr, style: const TextStyle(fontSize: 28, fontWeight: FontWeight.w800, letterSpacing: 3)),
                Text(o.link, textDirection: TextDirection.ltr, style: const TextStyle(fontSize: 12)),
                const SizedBox(height: 10),
                Wrap(spacing: 8, children: [
                  OutlinedButton.icon(onPressed: () => _copy(t, o.code), icon: const Icon(Icons.copy_rounded, size: 18), label: Text(t('g.ref.copyCode'))),
                  OutlinedButton.icon(
                      onPressed: () => _copy(t, '${t('g.ref.shareText', {'code': o.code, 'amount': o.friendReward})} ${o.link}'),
                      icon: const Icon(Icons.share_rounded, size: 18),
                      label: Text(t('g.ref.share'))),
                ]),
              ]),
            ),
            const SizedBox(height: 10),
            TwoUp(StatTile(label: t('g.ref.earned'), value: pkr(o.earned)),
                StatTile(label: t('g.ref.rewarded'), value: '${o.rewardedCount}', hint: t('g.ref.pending', {'count': o.pendingCount}))),
            StatTile(label: t('g.ref.next'), value: pkr(o.nextReward), hint: t('g.ref.friendGets', {'amount': o.friendReward})),
            SectionLabel(t('g.ref.tiers')),
            Text(t('g.ref.tiersHint', {'amount': o.qualifyingPayment}), style: const TextStyle(fontSize: 12)),
            const SizedBox(height: 8),
            for (final tier in o.tiers)
              LineItem(
                title: tier.to == null ? t('g.ref.tierOpen', {'from': tier.from}) : t('g.ref.tierRange', {'from': tier.from, 'to': tier.to}),
                subtitle: t('g.ref.perFriend'),
                trailing: Text(pkr(tier.amount), style: const TextStyle(fontWeight: FontWeight.w800)),
              ),
            SectionLabel(t('g.ref.invited')),
            if (o.invited.isEmpty) EmptyState(icon: Icons.group_outlined, title: t('g.ref.noneYet'), body: t('g.ref.noneYetHint')),
            for (final f in o.invited)
              LineItem(title: f.name, subtitle: '${t('g.ref.joined')} ${shortDate(f.joinedAt)}', trailing: StatusChip(f.status)),
            if (o.referredBy == null) ...[
              SectionLabel(t('g.ref.haveCode')),
              Text(t('g.ref.haveCodeHint', {'amount': o.friendReward}), style: const TextStyle(fontSize: 12)),
              const SizedBox(height: 8),
              GlassField(controller: _code, label: t('g.ref.friendCode'), ltr: true, onChanged: (_) => setState(() {})),
              const SizedBox(height: 10),
              GradientButton(label: t('g.ref.apply'), loading: _busy, onPressed: _code.text.trim().length >= 4 ? () => _apply(t) : null),
              if (_msg != null) FormMessage(text: _msg!.$1, ok: _msg!.$2),
            ] else
              Padding(
                padding: const EdgeInsets.only(top: 12),
                child: Row(children: [
                  Expanded(child: Text(t('g.ref.referredBy', {'code': o.referredBy!.code}))),
                  StatusChip(o.referredBy!.status),
                ]),
              ),
          ]),
    );
  }
}
