import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/payments_models.dart';
import '../../core/payments_repo.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import 'pay_widgets.dart';
import 'schedule_words.dart';

/// `/pay/scheduled` — standing payments (mobile screen 27).
///
/// ## What this screen is really for
///
/// A scheduled payment is money that leaves without anyone deciding to send it
/// that day. That makes the important question not "what did I set up" but
/// "what is about to happen", so the screen leads with the next run rather than
/// with a list sorted by creation date.
///
/// Paused schedules sit below active ones instead of being hidden: a paused
/// standing order is a thing people forget they paused, and then wonder why the
/// rent did not go out.
class ScheduledScreen extends ConsumerStatefulWidget {
  const ScheduledScreen({super.key});

  @override
  ConsumerState<ScheduledScreen> createState() => _ScheduledScreenState();
}

class _ScheduledScreenState extends ConsumerState<ScheduledScreen> {
  bool _calendar = false;

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final schedules = ref.watch(schedulesProvider);

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/pay')),
        title: Text(t('mp.sc.title')),
        backgroundColor: Colors.transparent,
        actions: [
          // A list answers "what have I set up"; a calendar answers "what is
          // hitting my balance this month". Both are asked, so both exist —
          // and it is a toggle rather than two screens because they are the
          // same data seen from two angles.
          IconButton(
            tooltip: _calendar ? t('mp.sc.list') : t('mp.sc.calendar'),
            icon: Icon(_calendar ? Icons.view_list_rounded : Icons.calendar_month_rounded),
            onPressed: () => setState(() => _calendar = !_calendar),
          ),
          const LanguageToggle(),
          const ThemeToggle(),
          const SizedBox(width: 8),
        ],
      ),
      floatingActionButton: FloatingActionButton.extended(
        onPressed: () => context.go('/pay/scheduled/new'),
        icon: const Icon(Icons.add_rounded),
        label: Text(t('mp.sc.new')),
      ),
      body: AuroraBackground(
        intensity: 0.7,
        child: SafeArea(
          child: schedules.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(
              child: Padding(padding: const EdgeInsets.all(24), child: ErrorBanner(apiErrorMessage(e))),
            ),
            data: (rows) {
              if (rows.isEmpty) return _empty(context, muted, t);
              if (_calendar) return _MonthView(schedules: rows);

              final active = rows.where((s) => s.status == 'active').toList()
                ..sort((a, b) => (a.nextRunAt ?? '9').compareTo(b.nextRunAt ?? '9'));
              final other = rows.where((s) => s.status != 'active').toList();
              final next = active.isEmpty ? null : active.first;

              return RefreshIndicator(
                onRefresh: () async => ref.invalidate(schedulesProvider),
                child: ListView(
                  padding: const EdgeInsets.fromLTRB(20, 8, 20, 96),
                  physics: const AlwaysScrollableScrollPhysics(),
                  children: [
                    FadeInColumn(children: [
                      if (next != null) ...[
                        GlassCard(
                          child: Column(children: [
                            Text(t('mp.sc.nextPayment'),
                                style: TextStyle(
                                    fontSize: 10,
                                    letterSpacing: 1.1,
                                    fontWeight: FontWeight.w700,
                                    color: muted)),
                            const SizedBox(height: 10),
                            Money(next.amount, next.asset, size: 28),
                            const SizedBox(height: 4),
                            Text(t('mp.sc.to', {'name': next.recipient.displayName ?? next.recipient.handle}),
                                style: TextStyle(fontSize: 13, color: muted)),
                            const SizedBox(height: 8),
                            Text(
                              _nextRunLocal(next) == null ? t('mp.sc.noDate') : _whenPhrase(t, _nextRunLocal(next)),
                              style: const TextStyle(fontWeight: FontWeight.w700),
                            ),
                          ]),
                        ),
                        const SizedBox(height: 22),
                      ],

                      if (active.isNotEmpty) ...[
                        _Heading(t('mp.sc.active', {'count': active.length}), muted),
                        for (final s in active) _ScheduleRow(schedule: s),
                        const SizedBox(height: 12),
                      ],

                      if (other.isNotEmpty) ...[
                        _Heading(t('mp.sc.other', {'count': other.length}), muted),
                        for (final s in other) _ScheduleRow(schedule: s),
                      ],
                    ]),
                  ],
                ),
              );
            },
          ),
        ),
      ),
    );
  }

  Widget _empty(BuildContext context, Color? muted, Translator t) => Center(
        child: Padding(
          padding: const EdgeInsets.all(32),
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            Icon(Icons.event_repeat_rounded, size: 44, color: muted),
            const SizedBox(height: 14),
            Text(t('mp.sc.none'), style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
            const SizedBox(height: 6),
            Text(
              t('mp.sc.noneBody'),
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 13, color: muted),
            ),
            const SizedBox(height: 18),
            GradientButton(
              label: t('mp.sc.create'),
              icon: Icons.add_rounded,
              onPressed: () => context.go('/pay/scheduled/new'),
            ),
          ]),
        ),
      );
}

/// A month grid with a dot on every day something is due.
///
/// ## Why it only marks `nextRunAt`
///
/// Filling the month would mean projecting the recurrence forward on the client
/// — a second implementation of `recurrence.ts`, free to disagree with the one
/// that actually moves money, and wrong in exactly the cases that matter
/// (month-end clamping, daylight saving). The server states the next run; this
/// draws what the server said and nothing it made up.
///
/// So a monthly schedule shows one dot, not twelve. The header says so, because
/// a calendar that looks emptier than reality is only honest if it admits it.
class _MonthView extends ConsumerStatefulWidget {
  const _MonthView({required this.schedules});
  final List<Schedule> schedules;

  @override
  ConsumerState<_MonthView> createState() => _MonthViewState();
}

class _MonthViewState extends ConsumerState<_MonthView> {
  late DateTime _month = DateTime(DateTime.now().year, DateTime.now().month);
  DateTime? _selected;

  Map<int, List<Schedule>> get _byDay {
    final out = <int, List<Schedule>>{};
    for (final s in widget.schedules) {
      if (s.status != 'active') continue;
      // Same reason as `_whenPhrase`: a dot on the wrong day is worse than no
      // calendar at all, and `.toLocal()` puts a Karachi 9am payment on the
      // previous square for most of the world.
      final d = _nextRunLocal(s);
      if (d == null || d.year != _month.year || d.month != _month.month) continue;
      out.putIfAbsent(d.day, () => []).add(s);
    }
    return out;
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final words = ScheduleWords(t, ref.watch(localeProvider).languageCode);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final primary = Theme.of(context).colorScheme.primary;
    final byDay = _byDay;

    final first = DateTime(_month.year, _month.month, 1);
    final daysInMonth = DateTime(_month.year, _month.month + 1, 0).day;
    // `weekday` is 1=Monday…7=Sunday; the grid starts on Sunday, so Sunday
    // becomes 0 and everything else shifts down one.
    final leading = first.weekday % 7;
    final today = DateTime.now();
    final isThisMonth = today.year == _month.year && today.month == _month.month;

    final selectedDay = _selected == null ? null : byDay[_selected!.day];

    return ListView(
      padding: const EdgeInsets.fromLTRB(20, 8, 20, 96),
      children: [
        Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
          IconButton(
            icon: const Icon(Icons.chevron_left_rounded),
            onPressed: () => setState(() {
              _month = DateTime(_month.year, _month.month - 1);
              _selected = null;
            }),
          ),
          Text(t('mp.sc.monthYear', {'month': words.month(_month.month), 'year': _month.year}),
              style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
          IconButton(
            icon: const Icon(Icons.chevron_right_rounded),
            onPressed: () => setState(() {
              _month = DateTime(_month.year, _month.month + 1);
              _selected = null;
            }),
          ),
        ]),
        const SizedBox(height: 4),
        Row(
          children: [
            for (final d in [
              t('mp.wds.sun'), t('mp.wds.mon'), t('mp.wds.tue'), t('mp.wds.wed'),
              t('mp.wds.thu'), t('mp.wds.fri'), t('mp.wds.sat'),
            ])
              Expanded(
                child: Center(
                  child: Text(d,
                      maxLines: 1,
                      overflow: TextOverflow.fade,
                      softWrap: false,
                      style: TextStyle(fontSize: 11, fontWeight: FontWeight.w700, color: muted)),
                ),
              ),
          ],
        ),
        const SizedBox(height: 6),
        GridView.builder(
          shrinkWrap: true,
          physics: const NeverScrollableScrollPhysics(),
          gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(crossAxisCount: 7),
          itemCount: leading + daysInMonth,
          itemBuilder: (_, i) {
            if (i < leading) return const SizedBox.shrink();
            final day = i - leading + 1;
            final due = byDay[day];
            final isToday = isThisMonth && today.day == day;
            final isSelected = _selected?.day == day;

            return InkWell(
              borderRadius: BorderRadius.circular(12),
              onTap: due == null
                  ? null
                  : () => setState(() => _selected = DateTime(_month.year, _month.month, day)),
              child: Container(
                margin: const EdgeInsets.all(3),
                decoration: BoxDecoration(
                  borderRadius: BorderRadius.circular(12),
                  color: isSelected ? primary.withValues(alpha: 0.16) : null,
                  border: isToday ? Border.all(color: primary, width: 1.4) : null,
                ),
                child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
                  Text('$day',
                      style: TextStyle(
                        fontSize: 13,
                        fontWeight: due != null ? FontWeight.w800 : FontWeight.w400,
                        color: due != null ? null : muted,
                      )),
                  const SizedBox(height: 3),
                  if (due != null)
                    Row(
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: [
                        // One dot per payment, capped at three — beyond that the
                        // dots stop being countable and start being texture.
                        for (var k = 0; k < (due.length > 3 ? 3 : due.length); k++)
                          Container(
                            width: 5,
                            height: 5,
                            margin: const EdgeInsets.symmetric(horizontal: 1),
                            decoration: BoxDecoration(color: primary, shape: BoxShape.circle),
                          ),
                      ],
                    )
                  else
                    const SizedBox(height: 5),
                ]),
              ),
            );
          },
        ),
        const SizedBox(height: 10),
        Text(
          t('mp.sc.calNote'),
          textAlign: TextAlign.center,
          style: TextStyle(fontSize: 11, color: muted),
        ),
        const SizedBox(height: 16),

        if (selectedDay != null) ...[
          Text(
            selectedDay.length == 1
                ? t('mp.sc.day1', {'day': _selected!.day, 'month': words.month(_month.month)})
                : t('mp.sc.dayN', {'day': _selected!.day, 'month': words.month(_month.month), 'count': selectedDay.length}),
            style: const TextStyle(fontWeight: FontWeight.w700),
          ),
          const SizedBox(height: 8),
          for (final s in selectedDay) _ScheduleRow(schedule: s),
        ] else ...[
          Text(t('mp.sc.monthTotal'),
              style: TextStyle(fontSize: 10, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted)),
          const SizedBox(height: 6),
          // Summed as minor-unit integers via string parsing on the server's
          // decimal strings would be better still; here the count is what is
          // certain, so the count is what is shown.
          Text(
            byDay.isEmpty
                ? t('mp.sc.nothingIn', {'month': words.month(_month.month)})
                : byDay.length == 1
                    ? t('mp.sc.dueAcross1', {'count': byDay.values.fold<int>(0, (a, b) => a + b.length)})
                    : t('mp.sc.dueAcrossN', {
                        'count': byDay.values.fold<int>(0, (a, b) => a + b.length),
                        'days': byDay.length,
                      }),
            style: TextStyle(color: muted),
          ),
        ],
      ],
    );
  }
}

class _Heading extends StatelessWidget {
  const _Heading(this.text, this.muted);
  final String text;
  final Color? muted;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: Text(text,
            style: TextStyle(fontSize: 10, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted)),
      );
}

class _ScheduleRow extends ConsumerWidget {
  const _ScheduleRow({required this.schedule});
  final Schedule schedule;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final words = ScheduleWords(t, ref.watch(localeProvider).languageCode);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.65);
    final primary = Theme.of(context).colorScheme.primary;
    final s = schedule;
    final active = s.status == 'active';

    return Card(
      elevation: 0,
      margin: const EdgeInsets.only(bottom: 10),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: primary.withValues(alpha: 0.10)),
      ),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 12, 8, 6),
        child: Column(children: [
          Row(children: [
            Avatar(s.recipient.displayName ?? s.recipient.handle),
            const SizedBox(width: 12),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(s.name?.isNotEmpty == true ? s.name! : (s.recipient.displayName ?? s.recipient.handle),
                    maxLines: 1, overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontWeight: FontWeight.w700)),
                const SizedBox(height: 2),
                // The server's own rule, phrased in the reader's language. It
                // used to print `summary` — the server's English sentence —
                // which read as English inside the Urdu app (Phase 0–7 audit).
                // The words come from the same fields that sentence did.
                Text(_ruleText(words, s), style: TextStyle(fontSize: 12, color: muted)),
              ]),
            ),
            const SizedBox(width: 8),
            Column(crossAxisAlignment: CrossAxisAlignment.end, children: [
              Money(s.amount, s.asset),
              const SizedBox(height: 2),
              StatusPill(s.status),
            ]),
          ]),
          const SizedBox(height: 6),
          Row(children: [
            Icon(active ? Icons.schedule_rounded : Icons.pause_circle_outline_rounded, size: 14, color: muted),
            const SizedBox(width: 5),
            Expanded(
              child: Text(
                active
                    ? (_nextRunLocal(s) == null
                        ? t('mp.sc.noNext')
                        : t('mp.sc.next', {'when': _whenPhrase(t, _nextRunLocal(s))}))
                    : s.occurrences == 1
                        ? t('mp.sc.paused1')
                        : t('mp.sc.pausedN', {'count': s.occurrences}),
                style: TextStyle(fontSize: 11, color: muted),
              ),
            ),
            if (active)
              TextButton(
                onPressed: () async {
                  await ref.read(paymentsRepoProvider).updateSchedule(s.id, {'status': 'paused'});
                  ref.invalidate(schedulesProvider);
                },
                child: Text(t('mp.sc.pause'), style: const TextStyle(fontSize: 12)),
              )
            else if (s.status == 'paused')
              TextButton(
                onPressed: () async {
                  await ref.read(paymentsRepoProvider).updateSchedule(s.id, {'status': 'active'});
                  ref.invalidate(schedulesProvider);
                },
                child: Text(t('mp.sc.resume'), style: const TextStyle(fontSize: 12)),
              ),
            if (s.status != 'cancelled')
              IconButton(
                tooltip: t('mp.sc.cancel'),
                iconSize: 18,
                color: muted,
                icon: const Icon(Icons.delete_outline_rounded),
                onPressed: () => _confirmCancel(context, ref, s, t, _ruleText(words, s)),
              ),
          ]),
        ]),
      ),
    );
  }

  /// Cancelling is permanent and the row it lives on is small, so it asks.
  /// Pause does not ask — pausing is reversible from the same button.
  Future<void> _confirmCancel(BuildContext context, WidgetRef ref, Schedule s, Translator t, String rule) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text(t('mp.sc.cancelTitle')),
        content: Text(t('mp.sc.cancelBody', {'rule': rule})),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: Text(t('mp.sc.keep'))),
          TextButton(
            onPressed: () => Navigator.pop(c, true),
            style: TextButton.styleFrom(foregroundColor: Theme.of(c).colorScheme.error),
            child: Text(t('mp.sc.cancelConfirm')),
          ),
        ],
      ),
    );
    if (ok != true) return;
    await ref.read(paymentsRepoProvider).cancelSchedule(s.id);
    ref.invalidate(schedulesProvider);
  }
}

/// The rule in words; a dated one-off reads its date from `startAt`.
String _ruleText(ScheduleWords words, Schedule s) =>
    words.describe(s.rule, startAt: s.rule.freq == 'once' ? DateTime.tryParse(s.startAt)?.toLocal() : null);

/// When a schedule next runs, in *its own* timezone.
///
/// `nextRunAt` is an instant, and rendering it with `.toLocal()` reads it in the
/// device's zone — which produced a row captioned "Monthly on the 1st at 09:00"
/// with "Next on 31/8" printed underneath it. Both facts came from the same
/// object and they contradicted each other, because 09:00 Asia/Karachi is 04:00Z
/// and every reviewer west of UTC+4 sees the day before.
///
/// `nextRunLocal` is wall-clock text with no offset, computed by the service
/// that owns the zone. Parsing it yields those numbers verbatim, which is the
/// point: no conversion can happen, so none can be wrong.
DateTime? _nextRunLocal(Schedule s) {
  if (s.nextRunLocal != null) return DateTime.tryParse(s.nextRunLocal!);
  // Older responses predate the field. Falling back is better than showing
  // nothing, and it is the same value the screen used to show.
  return s.nextRunAt == null ? null : DateTime.tryParse(s.nextRunAt!)?.toLocal();
}

/// "tomorrow", "in 3 days", "on 14/9".
///
/// A date is a lookup; "tomorrow" is an answer. Beyond a week the distance stops
/// being meaningful and the actual date is more use.
String _whenPhrase(Translator t, DateTime? when) {
  final d = when;
  if (d == null) return '—';
  final now = DateTime.now();
  final days = DateTime(d.year, d.month, d.day).difference(DateTime(now.year, now.month, now.day)).inDays;
  if (days < 0) return t('mp.wh.overdue');
  if (days == 0) return t('mp.wh.today');
  if (days == 1) return t('mp.wh.tomorrow');
  if (days <= 7) return t('mp.wh.inDays', {'n': days});
  return t('mp.wh.on', {'date': '${d.day}/${d.month}'});
}
