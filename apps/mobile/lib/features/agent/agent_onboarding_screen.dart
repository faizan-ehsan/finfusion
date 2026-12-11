import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/growth_models.dart';
import '../../core/growth_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../widgets/ui_kit.dart';
import '../grow/grow_widgets.dart';

/// Agent #1 — the application: the shop's details, the agreement, and submit.
/// The three papers (CNIC front and back, a photo of the shop) are uploaded
/// from the web portal, where a file can be chosen; this screen says which are
/// still missing. An invitation from a super-agent can be accepted or
/// declined here.
class AgentOnboardingScreen extends ConsumerStatefulWidget {
  const AgentOnboardingScreen({super.key});
  @override
  ConsumerState<AgentOnboardingScreen> createState() => _AgentOnboardingScreenState();
}

class _AgentOnboardingScreenState extends ConsumerState<AgentOnboardingScreen> {
  final _name = TextEditingController();
  final _address = TextEditingController();
  final _city = TextEditingController();
  final _phone = TextEditingController();
  String _kind = 'agent';
  bool _agree = false;
  bool _busy = false;
  bool _filled = false;
  (String, bool)? _msg;

  @override
  void dispose() {
    for (final c in [_name, _address, _city, _phone]) {
      c.dispose();
    }
    super.dispose();
  }

  void _fill(AgentAccount? a) {
    if (_filled || a == null) return;
    _filled = true;
    _name.text = a.businessName ?? '';
    _address.text = a.shopAddress ?? '';
    _city.text = a.city ?? '';
    _phone.text = a.phone ?? '';
    _kind = a.requestedKind;
  }

  Future<void> _act(Future<void> Function() fn, String done) async {
    setState(() {
      _busy = true;
      _msg = null;
    });
    try {
      await fn();
      _msg = (done, true);
      ref.invalidate(agentMeProvider);
    } catch (e) {
      _msg = (apiErrorMessage(e), false);
    }
    if (mounted) setState(() => _busy = false);
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final me = ref.watch(agentMeProvider);
    return GrowPage(
      title: t('g.onboard.title'),
      back: '/grow',
      intro: t('g.onboard.intro'),
      onRefresh: () async => ref.invalidate(agentMeProvider),
      children: asyncList<AgentMe>(me, () => ref.invalidate(agentMeProvider), (m) {
        final a = m.agent;
        _fill(a);
        final editable = a == null || const {'invited', 'draft', 'rejected'}.contains(a.status);
        final have = (a?.documents ?? const <AgentDocument>[]).map((d) => d.kind).toSet();
        const papers = ['cnic_front', 'cnic_back', 'shop_photo'];
        return [
          if (a != null) Align(alignment: AlignmentDirectional.centerStart, child: StatusChip(a.status)),
          if (!m.eligible && a == null) ...[
            SectionLabel(t('g.onboard.kycTitle')),
            Text(t('g.onboard.kycBody')),
            TextButton(onPressed: () => context.go('/kyc/document'), child: Text(t('g.onboard.kycAction'))),
          ],
          if (a?.status == 'pending') ...[SectionLabel(t('g.onboard.pendingTitle')), Text(t('g.onboard.pendingBody'))],
          if (a?.status == 'rejected' && a?.decisionNote != null) ...[
            SectionLabel(t('g.onboard.rejectedTitle')),
            Text(a!.decisionNote!),
          ],
          if (isApproved(a)) ...[
            SectionLabel(t('g.onboard.approvedTitle')),
            Text(t('g.onboard.approvedBody', {'code': a!.agentCode})),
            const SizedBox(height: 8),
            GradientButton(label: t('g.onboard.toDashboard'), onPressed: () => context.go('/agent')),
          ],
          if (a != null && a.invited && a.parent != null && editable) ...[
            SectionLabel(t('g.onboard.invitedTitle')),
            Text(t('g.onboard.invitedBody', {'name': a.parent!.businessName ?? a.parent!.agentCode})),
            TextButton(
              onPressed: _busy ? null : () => _act(() => ref.read(growthRepoProvider).decline(), t('g.onboard.decline')),
              child: Text(t('g.onboard.decline')),
            ),
          ],
          SectionLabel(t('g.onboard.details')),
          GlassField(controller: _name, label: t('g.onboard.businessName'), icon: Icons.storefront_outlined),
          const SizedBox(height: 8),
          GlassField(controller: _city, label: t('g.onboard.city')),
          const SizedBox(height: 8),
          GlassField(controller: _address, label: t('g.onboard.address')),
          const SizedBox(height: 8),
          GlassField(controller: _phone, label: t('g.onboard.phone'), keyboardType: TextInputType.phone, ltr: true),
          const SizedBox(height: 4),
          Text(t('g.onboard.phoneHint'), style: const TextStyle(fontSize: 12)),
          const SizedBox(height: 8),
          SegmentedButton<String>(
            segments: [
              ButtonSegment(value: 'agent', label: Text(t('g.kind.agent'))),
              ButtonSegment(value: 'super_agent', label: Text(t('g.kind.super_agent'))),
            ],
            selected: {_kind},
            onSelectionChanged: editable && a?.parent == null ? (v) => setState(() => _kind = v.first) : null,
          ),
          if (editable) ...[
            const SizedBox(height: 12),
            GradientButton(
              key: const Key('agent-save'),
              label: t('g.onboard.save'),
              loading: _busy,
              onPressed: !m.eligible && a == null
                  ? null
                  : () => _act(
                        () => ref.read(growthRepoProvider).saveApplication(
                              businessName: _name.text.trim(),
                              shopAddress: _address.text.trim(),
                              city: _city.text.trim(),
                              phone: _phone.text.trim(),
                              requestedKind: _kind,
                            ),
                        t('g.onboard.save'),
                      ),
            ),
          ],
          if (a != null) ...[
            SectionLabel(t('g.onboard.papers')),
            for (final p in papers)
              LineItem(
                icon: have.contains(p) ? Icons.check_circle_rounded : Icons.upload_file_rounded,
                title: t('g.doc.$p'),
                subtitle: have.contains(p) ? null : t('g.onboard.notSent'),
              ),
            Text(t('g.onboard.papersOnWeb'), style: const TextStyle(fontSize: 12)),
          ],
          if (a != null && editable) ...[
            SectionLabel(t('g.onboard.agreementTitle')),
            Text(t('g.onboard.agreementBody')),
            CheckboxListTile(
              contentPadding: EdgeInsets.zero,
              value: _agree,
              onChanged: (v) => setState(() => _agree = v ?? false),
              title: Text(t('g.onboard.agree')),
              controlAffinity: ListTileControlAffinity.leading,
            ),
            GradientButton(
              label: t('g.onboard.submit'),
              loading: _busy,
              onPressed: _agree && papers.every(have.contains)
                  ? () => _act(() => ref.read(growthRepoProvider).submit(), t('g.onboard.pendingTitle'))
                  : null,
            ),
            if (!papers.every(have.contains))
              Padding(padding: const EdgeInsets.only(top: 6), child: Text(t('g.onboard.needPapers'), style: const TextStyle(fontSize: 12))),
          ],
          if (_msg != null) FormMessage(text: _msg!.$1, ok: _msg!.$2),
        ];
      }),
    );
  }
}

bool isApproved(AgentAccount? a) => a != null && (a.status == 'approved' || a.status == 'suspended');
