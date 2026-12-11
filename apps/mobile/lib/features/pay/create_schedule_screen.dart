import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/payments_models.dart';
import '../../core/payments_repo.dart';
import '../../widgets/common.dart';
import '../../widgets/step_up_sheet.dart';
import '../../widgets/ui_kit.dart';
import 'pay_widgets.dart';
import 'schedule_words.dart';


/// `/pay/scheduled/new` — set up a standing payment (mobile screen 28).
///
/// ## The hard part is not the form
///
/// It is that a recurrence rule is abstract and its consequences are not. So the
/// screen never shows the user `{freq: 'monthly', dayOfMonth: 1, hour: 9}`; it
/// shows "Every month on the 1st at 09:00" and, underneath, the actual next
/// date. The sentence is assembled here from the same fields the server will
/// receive, so what is agreed to is what gets stored.
///
/// ## Timezone is sent, never guessed
///
/// `DateTime.now().timeZoneName` gives an abbreviation like `PKT`, which is not
/// an IANA zone and would be rejected. The server requires IANA precisely so
/// that "9am" survives a daylight-saving change, so the app must send a real
/// one — and the honest way to get it, without `flutter_timezone`, is to offer
/// the user a short list and default to the one their offset matches.
class CreateScheduleScreen extends ConsumerStatefulWidget {
  const CreateScheduleScreen({super.key});

  @override
  ConsumerState<CreateScheduleScreen> createState() => _CreateScheduleScreenState();
}

class _CreateScheduleScreenState extends ConsumerState<CreateScheduleScreen> {
  final _amount = TextEditingController();
  final _name = TextEditingController();
  final _note = TextEditingController();

  String? _to;
  String? _toName;

  String _freq = 'monthly';
  int _interval = 1;
  int _weekday = 1;
  int _dayOfMonth = 1;
  int _month = 1;
  TimeOfDay _time = const TimeOfDay(hour: 9, minute: 0);
  late String _timezone = _guessZone();
  DateTime _startAt = DateTime.now().add(const Duration(days: 1));
  DateTime? _endAt;
  int? _maxOccurrences;

  bool _saving = false;
  String? _error;
  bool _stepUpNeeded = false;

  /// A short list of IANA zones, defaulted by the device's current UTC offset.
  ///
  /// Not a guess dressed as a fact: the offset narrows it to a handful and the
  /// user can correct it. Offering all ~400 zones in a dropdown would be worse
  /// for everyone than offering the six that cover this app's users.
  static const _zones = <String, int>{
    'Asia/Karachi': 5,
    'Asia/Dubai': 4,
    'Europe/London': 0,
    'Europe/Berlin': 1,
    'America/New_York': -5,
    'Asia/Tokyo': 9,
  };

  static String _guessZone() {
    final offsetHours = DateTime.now().timeZoneOffset.inHours;
    for (final e in _zones.entries) {
      if (e.value == offsetHours) return e.key;
    }
    return 'Asia/Karachi';
  }

  @override
  void dispose() {
    _amount.dispose();
    _name.dispose();
    _note.dispose();
    super.dispose();
  }

  /// The schedule's words in the reader's language (weekday, month and the
  /// rule as a sentence) — the same phrasing the list screen uses.
  ScheduleWords get _words =>
      ScheduleWords(ref.read(tProvider), ref.read(localeProvider).languageCode);

  /// The draft rule, shaped like the one the server will send back.
  ScheduleRule get _draft => ScheduleRule(
        freq: _freq,
        interval: _freq == 'once' ? 1 : _interval,
        hour: _time.hour,
        minute: _time.minute,
        timezone: _timezone,
        weekday: _weekday,
        dayOfMonth: _dayOfMonth,
        month: _month,
      );

  /// The rule as a sentence.
  String get _summary => _words.describe(_draft, startAt: _freq == 'once' ? _startAt : null);

  /// What ends it, said plainly. "Until 1/1/2027" and "12 payments then stop"
  /// are the two things people actually mean, and "forever" is worth spelling
  /// out because it is the default and the one with consequences.
  String get _endsPhrase {
    final t = ref.read(tProvider);
    if (_maxOccurrences != null) return t('mp.cs.stopsAfter', {'n': _maxOccurrences});
    if (_endAt != null) return t('mp.cs.stopsOn', {'date': ScheduleWords.dmy(_endAt!)});
    return t('mp.cs.forever');
  }

  Future<void> _save() async {
    setState(() {
      _saving = true;
      _error = null;
      _stepUpNeeded = false;
    });
    try {
      final s = await ref.read(paymentsRepoProvider).createSchedule({
        'to': _to,
        'asset': 'USD',
        'amount': _amount.text.trim(),
        'freq': _freq,
        if (_freq != 'once') 'interval': _interval,
        'timezone': _timezone,
        'hour': _time.hour,
        'minute': _time.minute,
        if (_freq == 'weekly') 'weekday': _weekday,
        if (_freq == 'monthly' || _freq == 'yearly') 'dayOfMonth': _dayOfMonth,
        if (_freq == 'yearly') 'month': _month,
        'startAt': _startAt.toUtc().toIso8601String(),
        if (_endAt != null) 'endAt': _endAt!.toUtc().toIso8601String(),
        if (_maxOccurrences != null) 'maxOccurrences': _maxOccurrences,
        if (_name.text.trim().isNotEmpty) 'name': _name.text.trim(),
        if (_note.text.trim().isNotEmpty) 'note': _note.text.trim(),
      }, newIdempotencyKey('sched'));
      if (!mounted) return;
      ref.invalidate(schedulesProvider);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(
          content: Text(ref.read(tProvider)('mp.cs.scheduled', {
        'rule': _words.describe(s.rule, startAt: DateTime.tryParse(s.startAt)?.toLocal()),
      }))));
      context.go('/pay/scheduled');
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
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final ready = _to != null && _amount.text.trim().isNotEmpty;

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/pay/scheduled')),
        title: Text(t('mp.cs.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.7,
        child: SafeArea(
          child: _to == null
              // The picker takes the whole screen while it is the question.
              // Cramming it into a field at the top of a long form is how you
              // get people typing an @tag into the amount box.
              // Padded to match every other screen. Unpadded, the picker's
              // search field ran edge to edge and sat flush against the app
              // bar, while the form that replaces it a tap later is inset 20 —
              // the same screen appearing to change width mid-flow.
              ? Padding(
                  padding: const EdgeInsets.fromLTRB(20, 12, 20, 0),
                  child: RecipientPicker(
                  // The picker hands back both the resolved person *and* the
                  // handle that was typed. The handle is what gets stored: a
                  // schedule that outlives a display-name change should still
                  // pay the same account.
                  onPick: (r, handle) => setState(() {
                    _to = handle;
                    _toName = r.displayName;
                  }),
                    onScan: () => context.go('/pay/scan?next=/pay/scheduled/new'),
                  ),
                )
              : ListView(
                  padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
                  children: [
                    FadeInColumn(children: [
                      ListTile(
                        contentPadding: EdgeInsets.zero,
                        leading: Avatar(_toName ?? _to),
                        title: Text(_toName ?? _to!, style: const TextStyle(fontWeight: FontWeight.w700)),
                        subtitle: Handle(_to!, muted: muted),
                        trailing: TextButton(
                          onPressed: () => setState(() {
                            _to = null;
                            _toName = null;
                          }),
                          child: Text(t('mp.cs.change')),
                        ),
                      ),
                      const Divider(),
                      const SizedBox(height: 8),

                      // The currency is a sibling widget, not `suffixText`.
                      //
                      // With a centred field and `InputBorder.none`, the suffix
                      // is laid out at the far edge and simply was not on
                      // screen: the amount rendered as a bare "0.00" with no
                      // indication of what it was 0.00 *of*. An unlabelled
                      // number is the last thing a money field should be.
                      Row(
                        mainAxisAlignment: MainAxisAlignment.center,
                        crossAxisAlignment: CrossAxisAlignment.baseline,
                        textBaseline: TextBaseline.alphabetic,
                        children: [
                          Flexible(
                            child: IntrinsicWidth(
                              child: TextField(
                                controller: _amount,
                                textAlign: TextAlign.center,
                                keyboardType: const TextInputType.numberWithOptions(decimal: true),
                                inputFormatters: [FilteringTextInputFormatter.allow(RegExp(r'[0-9.]'))],
                                style: const TextStyle(fontSize: 36, fontWeight: FontWeight.w800),
                                decoration: const InputDecoration(
                                  hintText: '0.00',
                                  border: InputBorder.none,
                                  isDense: true,
                                  // The theme fills inputs by default, which is
                                  // right for a labelled field in a form and
                                  // wrong here: shrink-wrapped to the hint, the
                                  // fill became a small pill clamped around
                                  // "0.00" instead of a headline amount.
                                  filled: false,
                                  contentPadding: EdgeInsets.symmetric(vertical: 8),
                                ),
                                onChanged: (_) => setState(() {}),
                              ),
                            ),
                          ),
                          const SizedBox(width: 6),
                          Text('USD',
                              style: TextStyle(
                                  fontSize: 16, fontWeight: FontWeight.w700, color: muted)),
                        ],
                      ),
                      const SizedBox(height: 12),

                      // --- The rule -------------------------------------------
                      Text(t('mp.cs.howOften'),
                          style: TextStyle(
                              fontSize: 10, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted)),
                      const SizedBox(height: 8),
                      Wrap(
                        spacing: 8,
                        children: [
                          for (final f in ['once', 'daily', 'weekly', 'monthly', 'yearly'])
                            ChoiceChip(
                              label: Text(_words.freq(f)),
                              selected: _freq == f,
                              onSelected: (_) => setState(() => _freq = f),
                            ),
                        ],
                      ),
                      const SizedBox(height: 14),

                      if (_freq == 'weekly')
                        _Picker(
                          label: t('mp.cs.on'),
                          value: _words.weekday(_weekday),
                          onTap: () => _pickFromList(
                            t('mp.cs.whichDay'),
                            _words.weekdays,
                            (i) => setState(() => _weekday = i),
                          ),
                        ),
                      if (_freq == 'monthly' || _freq == 'yearly')
                        _Picker(
                          label: t('mp.cs.dom'),
                          value: _words.day(_dayOfMonth),
                          // 29–31 are offered but flagged: the server clamps to
                          // the last day of a short month rather than skipping
                          // it, and the user should know that before February.
                          hint: _dayOfMonth > 28 ? t('mp.cs.short') : null,
                          onTap: () => _pickFromList(
                            t('mp.cs.whichDom'),
                            [for (var d = 1; d <= 31; d++) _words.day(d)],
                            (i) => setState(() => _dayOfMonth = i + 1),
                          ),
                        ),
                      if (_freq == 'yearly')
                        _Picker(
                          label: t('mp.cs.month'),
                          value: _words.month(_month),
                          onTap: () => _pickFromList(
                            t('mp.cs.whichMonth'),
                            [for (var m = 1; m <= 12; m++) _words.month(m)],
                            (i) => setState(() => _month = i + 1),
                          ),
                        ),
                      if (_freq != 'once')
                        _Picker(
                          label: t('mp.cs.repeat'),
                          value: _words.every(_freq, _interval),
                          onTap: () => _pickFromList(
                            t('mp.cs.howMany'),
                            [for (var i = 1; i <= 12; i++) _words.every(_freq, i)],
                            (i) => setState(() => _interval = i + 1),
                          ),
                        ),

                      _Picker(
                        label: t('mp.cs.at'),
                        value: _time.format(context),
                        onTap: () async {
                          final picked = await showTimePicker(context: context, initialTime: _time);
                          if (picked != null) setState(() => _time = picked);
                        },
                      ),
                      _Picker(
                        label: t('mp.cs.tz'),
                        value: _timezone,
                        hint: t('mp.cs.tzHint'),
                        onTap: () => _pickFromList(
                          t('mp.cs.whichTz'),
                          _zones.keys.toList(),
                          (i) => setState(() => _timezone = _zones.keys.elementAt(i)),
                        ),
                      ),
                      _Picker(
                        label: t('mp.cs.starting'),
                        value: ScheduleWords.dmy(_startAt),
                        onTap: () async {
                          final d = await showDatePicker(
                            context: context,
                            initialDate: _startAt,
                            firstDate: DateTime.now(),
                            lastDate: DateTime.now().add(const Duration(days: 3650)),
                          );
                          if (d != null) setState(() => _startAt = d);
                        },
                      ),
                      if (_freq != 'once')
                        _Picker(
                          label: t('mp.cs.ends'),
                          value: _endsPhrase,
                          onTap: _pickEnding,
                        ),

                      const SizedBox(height: 14),
                      TextField(
                        controller: _name,
                        maxLength: 80,
                        decoration: InputDecoration(
                          labelText: t('mp.cs.name'),
                          hintText: t('mp.cs.nameHint'),
                          prefixIcon: const Icon(Icons.label_outline_rounded),
                        ),
                      ),
                      TextField(
                        controller: _note,
                        maxLength: 140,
                        decoration: InputDecoration(
                          labelText: t('mp.cs.note'),
                          prefixIcon: const Icon(Icons.notes_rounded),
                        ),
                      ),
                      const SizedBox(height: 8),

                      // --- What you are agreeing to ---------------------------
                      GlassCard(
                        child: Column(children: [
                          Text(t('mp.cs.thisWill'),
                              style: TextStyle(
                                  fontSize: 10, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted)),
                          const SizedBox(height: 8),
                          Text(
                            _amount.text.trim().isEmpty
                                ? t('mp.cs.pickAmount')
                                : t('mp.cs.sendLine', {'amount': _amount.text.trim(), 'name': _toName ?? _to}),
                            textAlign: TextAlign.center,
                            style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 15),
                          ),
                          const SizedBox(height: 4),
                          Text(_summary, textAlign: TextAlign.center, style: TextStyle(color: muted)),
                          const SizedBox(height: 2),
                          Text(_endsPhrase, textAlign: TextAlign.center, style: TextStyle(fontSize: 12, color: muted)),
                        ]),
                      ),
                      const SizedBox(height: 12),

                      if (_error != null) ErrorBanner(_error!),
                      if (_stepUpNeeded) ...[
                        GlassCard(
                          padding: const EdgeInsets.all(16),
                          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                            Text(t('mp.cs.confirm'), style: const TextStyle(fontWeight: FontWeight.w700)),
                            const SizedBox(height: 4),
                            Text(
                              t('mp.cs.why'),
                              style: TextStyle(fontSize: 12, color: muted),
                            ),
                            const SizedBox(height: 10),
                            GradientButton(label: t('mp.cs.verify'), height: 44, onPressed: () async {
                  // In place, then retry (P5.11) — this used to open TOTP enrolment.
                  final ok = await showStepUpSheet(context, ref, reason: t('mp.cs.stepUp'));
                  if (ok) await _save();
                }),
                          ]),
                        ),
                        const SizedBox(height: 12),
                      ],

                      GradientButton(
                        label: t('mp.cs.submit'),
                        icon: Icons.event_available_rounded,
                        loading: _saving,
                        onPressed: (!ready || _saving) ? null : _save,
                      ),
                    ]),
                  ],
                ),
        ),
      ),
    );
  }

  Future<void> _pickFromList(String title, List<String> options, void Function(int) onPick) async {
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      builder: (c) => SafeArea(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          Padding(
            padding: const EdgeInsets.all(16),
            child: Text(title, style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
          ),
          Flexible(
            child: ListView.builder(
              shrinkWrap: true,
              itemCount: options.length,
              itemBuilder: (_, i) => ListTile(
                title: Text(options[i]),
                onTap: () {
                  onPick(i);
                  Navigator.pop(c);
                },
              ),
            ),
          ),
        ]),
      ),
    );
  }

  Future<void> _pickEnding() async {
    final t = ref.read(tProvider);
    await showModalBottomSheet<void>(
      context: context,
      builder: (c) => SafeArea(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          ListTile(
            leading: const Icon(Icons.all_inclusive_rounded),
            title: Text(t('mp.cs.untilCancel')),
            onTap: () {
              setState(() {
                _endAt = null;
                _maxOccurrences = null;
              });
              Navigator.pop(c);
            },
          ),
          ListTile(
            leading: const Icon(Icons.event_busy_rounded),
            title: Text(t('mp.cs.onDate')),
            onTap: () async {
              Navigator.pop(c);
              final d = await showDatePicker(
                context: context,
                initialDate: _startAt.add(const Duration(days: 365)),
                firstDate: _startAt,
                lastDate: DateTime.now().add(const Duration(days: 3650)),
              );
              if (d != null) {
                setState(() {
                  _endAt = d;
                  _maxOccurrences = null;
                });
              }
            },
          ),
          ListTile(
            leading: const Icon(Icons.repeat_one_rounded),
            title: Text(t('mp.cs.afterN')),
            onTap: () async {
              Navigator.pop(c);
              await _pickFromList(
                t('mp.cs.howManyPayments'),
                [for (var i = 1; i <= 60; i++) i == 1 ? t('mp.cs.payment1') : t('mp.cs.paymentsN', {'n': i})],
                (i) => setState(() {
                  _maxOccurrences = i + 1;
                  _endAt = null;
                }),
              );
            },
          ),
        ]),
      ),
    );
  }
}

class _Picker extends StatelessWidget {
  const _Picker({required this.label, required this.value, required this.onTap, this.hint});
  final String label;
  final String value;
  final String? hint;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.65);
    return ListTile(
      contentPadding: EdgeInsets.zero,
      dense: true,
      title: Text(label, style: TextStyle(fontSize: 13, color: muted)),
      subtitle: hint == null ? null : Text(hint!, style: TextStyle(fontSize: 11, color: muted)),
      trailing: Row(mainAxisSize: MainAxisSize.min, children: [
        Text(value, style: const TextStyle(fontWeight: FontWeight.w600)),
        const SizedBox(width: 4),
        Icon(Icons.chevron_right_rounded, size: 18, color: muted),
      ]),
      onTap: onTap,
    );
  }
}
