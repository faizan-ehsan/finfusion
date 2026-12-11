import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/money_repo.dart';
import '../../core/payments_models.dart';
import '../../core/payments_repo.dart';
import '../../core/providers.dart';
import '../../widgets/common.dart';
import '../../widgets/step_up_sheet.dart';
import '../../widgets/ui_kit.dart';
import 'pay_widgets.dart';

/// `/pay/request/:id` — track or settle a request (mobile screen 23).
///
/// ## Who is looking decides what they can do
///
/// The requester chases: remind, cancel. The person being asked pays or
/// declines. The web version showed "Send a reminder" and "Cancel" to everyone,
/// which meant a request could be *received* but never paid — `payRequest` and
/// `declineRequest` existed in the client and were wired to nothing at all.
///
/// The branch is on `requesterUserId` against the signed-in user, not on
/// anything the screen was navigated with, because a link to this screen can be
/// opened by either party.
class RequestDetailScreen extends ConsumerStatefulWidget {
  const RequestDetailScreen({super.key, required this.id});
  final String id;

  @override
  ConsumerState<RequestDetailScreen> createState() => _RequestDetailScreenState();
}

class _RequestDetailScreenState extends ConsumerState<RequestDetailScreen> {
  MoneyRequest? _request;
  String? _error;
  String? _notice;
  String? _busy;
  bool _stepUpNeeded = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final r = await ref.read(paymentsRepoProvider).requestOne(widget.id);
      if (mounted) setState(() => _request = r);
    } catch (e) {
      if (mounted) setState(() => _error = apiErrorMessage(e));
    }
  }

  Future<void> _act(String action) async {
    setState(() {
      _busy = action;
      _notice = null;
      _error = null;
      _stepUpNeeded = false;
    });
    final repo = ref.read(paymentsRepoProvider);
    try {
      switch (action) {
        case 'pay':
          await repo.payRequest(widget.id);
          _notice = ref.read(tProvider)('mp.rq.paid');
          // Paying moves money, so the balance and every feed are stale.
          ref.invalidate(walletsProvider);
          ref.invalidate(activityProvider);
        case 'decline':
          await repo.declineRequest(widget.id);
          _notice = ref.read(tProvider)('mp.rq.declined');
        case 'remind':
          await repo.remindRequest(widget.id);
          _notice = ref.read(tProvider)('mp.rq.reminded');
        case 'cancel':
          await repo.cancelRequest(widget.id);
          _notice = ref.read(tProvider)('mp.rq.cancelled');
      }
      await _load();
    } catch (e) {
      final code = e is DioException && e.response?.data is Map
          ? (e.response!.data['error']?['code'] as String?)
          : null;
      if (mounted) {
        setState(() {
          if (code == 'step_up_required') {
            _stepUpNeeded = true;
          } else {
            _error = apiErrorMessage(e);
          }
        });
      }
    } finally {
      if (mounted) setState(() => _busy = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final me = ref.watch(authControllerProvider).userId;
    final r = _request;

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/pay')),
        title: Text(t('mp.rq.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.7,
        child: SafeArea(
          child: r == null
              ? (_error != null
                  ? Center(child: Padding(padding: const EdgeInsets.all(24), child: ErrorBanner(_error!)))
                  : const Center(child: CircularProgressIndicator()))
              : _body(r, me, muted),
        ),
      ),
    );
  }

  Widget _body(MoneyRequest r, String? me, Color? muted) {
    final t = ref.read(tProvider);
    final isRequester = me != null && me == r.requesterUserId;
    final open = r.status == 'pending' || r.status == 'partial';
    final paid = r.items.where((i) => RegExp('paid|settled', caseSensitive: false).hasMatch(i.status)).length;

    // The viewer's own unsettled line — what they would be paying. Nobody should
    // be able to pay twice, so a settled or declined line offers no button.
    RequestItem? mine;
    for (final i in r.items) {
      if (i.payeeUserId == me &&
          !RegExp('paid|settled|declined|cancelled', caseSensitive: false).hasMatch(i.status)) {
        mine = i;
      }
    }

    return ListView(
      padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
      children: [
        FadeInColumn(children: [
          GlassCard(
            child: Column(children: [
              Money(r.total, r.asset, size: 32),
              const SizedBox(height: 10),
              StatusPill(r.status),
              if (r.note != null && r.note!.isNotEmpty) ...[
                const SizedBox(height: 12),
                Text('“${r.note}”', textAlign: TextAlign.center),
              ],
              const SizedBox(height: 8),
              Text(
                isRequester
                    ? (r.items.length == 1 ? t('mp.rq.asked1') : t('mp.rq.askedN', {'count': r.items.length}))
                    : t('mp.rq.from', {'name': r.requesterName ?? t('mp.rq.someone')}),
                style: TextStyle(fontSize: 12, color: muted),
              ),
            ]),
          ),
          const SizedBox(height: 20),

          if (r.items.isNotEmpty) ...[
            Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
              Text(t('mp.rq.who'),
                  style: TextStyle(fontSize: 10, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted)),
              Text(t('mp.rq.progress', {'paid': paid, 'total': r.items.length}), style: TextStyle(fontSize: 12, color: muted)),
            ]),
            const SizedBox(height: 8),
            ClipRRect(
              borderRadius: BorderRadius.circular(999),
              child: LinearProgressIndicator(
                value: r.items.isEmpty ? 0 : paid / r.items.length,
                minHeight: 6,
                backgroundColor: Theme.of(context).colorScheme.primary.withValues(alpha: 0.12),
              ),
            ),
            const SizedBox(height: 12),
            for (final i in r.items)
              ListTile(
                contentPadding: EdgeInsets.zero,
                leading: Avatar(i.payeeName),
                // `payeeName`, never `displayName` — the web client asked for the
                // latter and rendered every participant blank.
                title: Text(i.payeeName ?? t('mp.rq.awaiting')),
                trailing: Row(mainAxisSize: MainAxisSize.min, children: [
                  Money(i.amount, r.asset),
                  const SizedBox(width: 8),
                  StatusPill(i.status),
                ]),
              ),
            const SizedBox(height: 12),
          ],

          if (_notice != null)
            Text(_notice!,
                textAlign: TextAlign.center,
                style: const TextStyle(color: Color(0xFF059669), fontWeight: FontWeight.w600)),
          if (_error != null) ErrorBanner(_error!),
          if (_stepUpNeeded) ...[
            const SizedBox(height: 8),
            GlassCard(
              padding: const EdgeInsets.all(16),
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(t('mp.rq.confirm'), style: const TextStyle(fontWeight: FontWeight.w700)),
                const SizedBox(height: 4),
                Text(
                  t('mp.rq.why', {'name': r.requesterName ?? t('mp.rq.thisPerson')}),
                  style: TextStyle(fontSize: 12, color: muted),
                ),
                const SizedBox(height: 10),
                GradientButton(label: t('mp.rq.verify'), height: 44, onPressed: () async {
                  final ok = await showStepUpSheet(context, ref, reason: t('mp.rq.stepUp'));
                  if (ok) await _act('pay');
                }),
              ]),
            ),
          ],

          const SizedBox(height: 12),
          if (open)
            isRequester
                ? Row(children: [
                    Expanded(
                      child: OutlinedButton.icon(
                        icon: const Icon(Icons.notifications_active_outlined, size: 18),
                        label: Text(t('mp.rq.remind')),
                        onPressed: _busy != null ? null : () => _act('remind'),
                      ),
                    ),
                    const SizedBox(width: 12),
                    Expanded(
                      child: TextButton.icon(
                        icon: const Icon(Icons.block_rounded, size: 18),
                        label: Text(t('mp.rq.cancel')),
                        onPressed: _busy != null ? null : () => _act('cancel'),
                      ),
                    ),
                  ])
                : mine == null
                    ? Text(t('mp.rq.settled'),
                        textAlign: TextAlign.center, style: TextStyle(fontSize: 12, color: muted))
                    : Column(children: [
                        GradientButton(
                          label: t('mp.rq.pay', {'amount': mine.amount, 'asset': r.asset}),
                          icon: Icons.check_rounded,
                          loading: _busy == 'pay',
                          onPressed: _busy != null ? null : () => _act('pay'),
                        ),
                        const SizedBox(height: 8),
                        TextButton(
                          onPressed: _busy != null ? null : () => _act('decline'),
                          child: Text(t('mp.rq.decline')),
                        ),
                      ]),
        ]),
      ],
    );
  }
}
