import '../../core/i18n/i18n.dart';
import '../../core/payments_models.dart';

/// A schedule's rule in the reader's language — the create form's preview and
/// the list's caption, from one place.
///
/// The server also sends `summary`, an English sentence it composed. Both
/// screens used to print that verbatim, so an Urdu reader saw "Monthly on the
/// 1st at 09:00" under an Urdu heading. Since the Phase 0–7 audit the server
/// sends the rule itself (`Schedule.rule`) and this phrases it; the keys are
/// listed literally so `i18n_test.dart` can see every one is used.
class ScheduleWords {
  const ScheduleWords(this.t, this.locale);

  final Translator t;

  /// `en` or `ur`. Decides whether a day of the month reads "1st" or "1".
  final String locale;

  static const _weekdays = [
    'mp.wd.sun', 'mp.wd.mon', 'mp.wd.tue', 'mp.wd.wed', 'mp.wd.thu', 'mp.wd.fri', 'mp.wd.sat',
  ];
  static const _months = [
    'mp.mo.1', 'mp.mo.2', 'mp.mo.3', 'mp.mo.4', 'mp.mo.5', 'mp.mo.6',
    'mp.mo.7', 'mp.mo.8', 'mp.mo.9', 'mp.mo.10', 'mp.mo.11', 'mp.mo.12',
  ];

  /// 0 = Sunday … 6 = Saturday, as the server numbers them.
  String weekday(int i) => t(_weekdays[i.clamp(0, 6)]);
  List<String> get weekdays => [for (final k in _weekdays) t(k)];

  /// 1 = January.
  String month(int m) => t(_months[(m - 1).clamp(0, 11)]);

  /// "1st" in English; Urdu says "1 تاریخ", and the sentence carries the word.
  String day(int n) => locale == 'ur' ? '$n' : _ordinal(n);

  String freq(String f) => switch (f) {
        'once' => t('mp.freq.once'),
        'daily' => t('mp.freq.daily'),
        'weekly' => t('mp.freq.weekly'),
        'monthly' => t('mp.freq.monthly'),
        'yearly' => t('mp.freq.yearly'),
        _ => f,
      };

  /// "1 day", "3 weeks" — the "Repeat every" picker.
  String every(String freq, int n) => switch (freq) {
        'daily' => n == 1 ? t('mp.unit.day1') : t('mp.unit.days', {'n': n}),
        'weekly' => n == 1 ? t('mp.unit.week1') : t('mp.unit.weeks', {'n': n}),
        'monthly' => n == 1 ? t('mp.unit.month1') : t('mp.unit.months', {'n': n}),
        'yearly' => n == 1 ? t('mp.unit.year1') : t('mp.unit.years', {'n': n}),
        _ => '$n',
      };

  static String clock(int hour, int minute) =>
      '${hour.toString().padLeft(2, '0')}:${minute.toString().padLeft(2, '0')}';

  static String dmy(DateTime d) => '${d.day}/${d.month}/${d.year}';

  /// The whole rule as a sentence. [startAt] dates a one-off, which the rule
  /// itself does not carry.
  String describe(ScheduleRule r, {DateTime? startAt}) {
    final time = clock(r.hour, r.minute);
    final n = r.interval;
    switch (r.freq) {
      case 'once':
        return startAt == null
            ? t('mp.sd.once')
            : t('mp.sd.onceOn', {'date': dmy(startAt), 'time': time});
      case 'daily':
        return n > 1 ? t('mp.sd.dailyN', {'n': n, 'time': time}) : t('mp.sd.daily', {'time': time});
      case 'weekly':
        final d = weekday(r.weekday ?? 0);
        return n > 1
            ? t('mp.sd.weeklyN', {'n': n, 'day': d, 'time': time})
            : t('mp.sd.weekly', {'day': d, 'time': time});
      case 'monthly':
        final d = day(r.dayOfMonth ?? 1);
        return n > 1
            ? t('mp.sd.monthlyN', {'n': n, 'day': d, 'time': time})
            : t('mp.sd.monthly', {'day': d, 'time': time});
      case 'yearly':
        return t('mp.sd.yearly', {'day': day(r.dayOfMonth ?? 1), 'month': month(r.month ?? 1), 'time': time});
      default:
        return r.freq;
    }
  }

  static String _ordinal(int n) {
    if (n % 100 >= 11 && n % 100 <= 13) return '${n}th';
    return switch (n % 10) {
      1 => '${n}st',
      2 => '${n}nd',
      3 => '${n}rd',
      _ => '${n}th',
    };
  }
}
