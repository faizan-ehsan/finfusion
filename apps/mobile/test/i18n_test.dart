import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

import 'package:finfusion/core/i18n/i18n.dart';
import 'package:finfusion/features/money/m04_widgets.dart';

/// The guard the Dart type system cannot give us.
///
/// `apps/web/src/lib/i18n/ur.ts` is typed `Record<keyof typeof en, string>`, so a
/// key present in one dictionary and absent from the other **fails to compile**.
/// Dart has no `keyof` and a `Map<String, String>` will happily be short a
/// hundred entries, so that compile-time guarantee has to be bought back at test
/// time. This is that purchase.
///
/// Both directions are checked. A key in `en` and not `ur` shows English to an
/// Urdu reader — bad but visible. A key in `ur` and not `en` is worse: it is
/// dead copy that no screen can ever reach, and it makes the Urdu file look more
/// complete than it is.
void main() {
  group('dictionaries', () {
    test('en and ur have exactly the same keys', () {
      final missingFromUr = en.keys.where((k) => !ur.containsKey(k)).toList()..sort();
      final missingFromEn = ur.keys.where((k) => !en.containsKey(k)).toList()..sort();

      expect(missingFromUr, isEmpty, reason: 'Untranslated keys: $missingFromUr');
      expect(missingFromEn, isEmpty, reason: 'Keys with no English source: $missingFromEn');
    });

    test('the dictionaries are not trivially small', () {
      // A parity check between two empty maps passes. This is the mutation
      // guard: it fails if somebody "fixes" a parity failure by emptying a file,
      // which is exactly the shortcut the failure invites.
      expect(en.length, greaterThan(150));
    });

    test('no message is blank', () {
      for (final entry in {...en, ...ur}.entries) {
        expect(entry.value.trim(), isNotEmpty, reason: '${entry.key} is blank');
      }
    });

    test('every translation carries the same placeholders as its source', () {
      final placeholders = RegExp(r'\{\{(\w+)\}\}');
      Set<String> varsIn(String s) =>
          placeholders.allMatches(s).map((m) => m.group(1)!).toSet();

      final broken = <String>[];
      for (final key in en.keys) {
        final source = varsIn(en[key]!);
        final target = varsIn(ur[key] ?? '');
        // A dropped placeholder is the silent one: the sentence still reads as
        // finished copy, with a hole where the amount should have been.
        if (source.difference(target).isNotEmpty || target.difference(source).isNotEmpty) {
          broken.add('$key: en$source vs ur$target');
        }
      }
      expect(broken, isEmpty, reason: broken.join('\n'));
    });

    test('every key is used by a screen', () {
      /*
       * A dictionary that only grows.
       *
       * Twenty of 246 keys were referenced by nothing. Mostly litter — generic
       * verbs written on the assumption that a dictionary should cover the
       * obvious vocabulary — but two were symptoms: `savings.showClosed` and
       * `topup.myNumber` were keys for UI nobody had built, and the first meant
       * `PocketCard`'s entire closed-pocket rendering was unreachable.
       *
       * That is why this test is worth its weight. A dead key is cheap; a dead
       * key that marks a missing feature is a gap hiding as tidiness.
       *
       * ## The dynamic families
       *
       * `categoryLabel`, `deliveryLabel` and `movementLabel` build their key at
       * runtime — `'billerCategory.$slug'` — so the literal never appears in the
       * source. They are declared here by *prefix*, not skipped by pattern, so
       * adding a fourth family is a deliberate line in this list rather than a
       * regex quietly widening.
       */
      const dynamicPrefixes = [
        'billerCategory.',
        'delivery.',
        'movement.',
        // M05. `t('cards.type${_cap(option)}')` on the create screen and
        // `t('country.$code')` on the delivery form. Both build the key from a
        // closed set the screen iterates, so the literal never appears.
        //
        // Declared here rather than excused by pattern, and the cost of getting
        // that wrong is on the record: this test's first run against the card
        // screens reported ten unused keys, of which *seven* were these two
        // families and three were real — a reveal with no step-up path, a PIN
        // with no step-up path, and a frozen state nothing displayed. Widening
        // the rule to shut it up would have buried all three.
        'cards.type',
        'country.',
        // P5.11. `t('notifications.category.$c')` on the inbox's filter chips,
        // over the categories the notification templates declare.
        'notifications.category.',
        // P6.11. Each built from a closed set the screen iterates or the
        // service sends: the activity filters, kinds and status words; a
        // dispute's state, reason, reason hint and thread events; a
        // subscription's status and cadence; and the refusal codes in
        // `bizFailureCodes` (which `merchant_test.dart` holds to their keys).
        'act.filter.',
        'act.kind.',
        'act.status.',
        'biz.disputeState.',
        'biz.reason.',
        'biz.reasonHint.',
        'biz.event.',
        'biz.subStatus.',
        'biz.every.',
        'biz.fail.',
        // P7.7 (M07). Statuses, operation kinds, agent kinds, papers, alerts,
        // the ways a cash operation ends or is refused, score factors and the
        // reasons a loan says no, mission metrics, reward kinds, statement
        // kinds, the help questions and bill categories — each built from a
        // closed set the service sends or the screen iterates.
        'g.status.',
        'g.tx.kind.',
        'g.kind.',
        'g.doc.',
        'g.alert.',
        'g.cash.ended.',
        'g.cash.reason.',
        'g.loan.factor.',
        'g.loan.reason.',
        'g.ms.metric.',
        'g.grant.',
        'g.st.kind.',
        'g.help.',
        'g.cat.',
        // Phase 0–7 audit (M01 settings). Tiers, notification categories and
        // channels, and team roles — each from a closed set the screen
        // iterates or the service sends.
        'acc.tier.',
        'acc.np.cat.',
        'acc.np.ch.',
        'acc.biz.role.',
      ];

      final source = StringBuffer();
      for (final file in Directory('lib').listSync(recursive: true)) {
        if (file is! File || !file.path.endsWith('.dart')) continue;
        if (file.path.replaceAll(r'\', '/').contains('lib/core/i18n/')) continue;
        source.write(file.readAsStringSync());
      }
      final code = source.toString();

      final unused = en.keys
          .where((k) => !dynamicPrefixes.any(k.startsWith))
          .where((k) => !code.contains("'$k'"))
          .toList();
      expect(unused, isEmpty, reason: 'Keys no screen references: $unused');

      // And the families are real: each must have at least one member, or a
      // renamed prefix would silently excuse every key under it.
      for (final prefix in dynamicPrefixes) {
        expect(en.keys.any((k) => k.startsWith(prefix)), isTrue,
            reason: '$prefix is declared dynamic but has no keys');
      }
    });

    test('urdu is actually urdu', () {
      // Copying the English value across satisfies every check above, so this
      // one asks for Arabic-script characters. A placeholder-only entry
      // ('{{operator}}') is fine, and so is anything in `sameInBothLanguages` —
      // but only because it is named there, on purpose, with a reason.
      //
      // The allowlist is the point. Without it the honest fix for a format
      // string is to weaken the check for everything; with it, the one entry
      // that should not be translated is documented and the other 200 stay
      // guarded.
      const sameInBothLanguages = {
        // A number *mask*, not prose. Pakistani mobile numbers are written
        // 03xx xxxxxxx in both languages, and the field it labels accepts ASCII
        // digits — so translating the mask into Eastern Arabic numerals would
        // show a pattern the keyboard cannot produce.
        'topup.numberHint',
      };

      final arabic = RegExp(r'[؀-ۿ]');
      final untranslated = ur.entries
          .where((e) => !arabic.hasMatch(e.value))
          .where((e) => !e.value.startsWith('{{'))
          .where((e) => !sameInBothLanguages.contains(e.key))
          .map((e) => e.key)
          .toList();
      expect(untranslated, isEmpty, reason: 'Still English: $untranslated');

      // And the allowlist itself is checked, so a key deleted from the
      // dictionaries does not leave a permanent hole behind it.
      for (final key in sameInBothLanguages) {
        expect(ur.containsKey(key), isTrue, reason: '$key is allowlisted but gone');
      }
    });
  });

  group('translate', () {
    test('returns the key itself when it is missing', () {
      // Not an empty string. The notification service delivered blank titles for
      // a whole release because a missing key rendered as nothing at all.
      expect(translate('en', 'no.such.key'), 'no.such.key');
    });

    test('falls back to English for an untranslated key', () {
      expect(translate('xx', 'action.cancel'), en['action.cancel']);
    });

    test('fills placeholders', () {
      expect(
        translate('en', 'bill.pay', {'total': '1,240.00 PKR'}),
        'Pay 1,240.00 PKR',
      );
    });

    test('leaves an unsupplied placeholder visible', () {
      expect(translate('en', 'bill.pay'), 'Pay {{total}}');
      expect(translate('en', 'bill.pay', {'wrong': 'x'}), 'Pay {{total}}');
    });

    test('fills every occurrence, not just the first', () {
      expect(
        translate('en', 'topup.outOfRange', {'operator': 'Jazz', 'min': '50', 'max': '5,000'}),
        'Jazz accepts 50 to 5,000.',
      );
    });

    test('accepts non-string values', () {
      expect(translate('en', 'topup.validity', {'days': 30}), '30 days');
    });

    test('isolates filled-in values in Urdu, so "1,240.00 PKR" stays one unit', () {
      // Without the isolate the neutral space between the number and the code
      // takes the right-to-left direction and the two are shown reversed.
      expect(translate('ur', 'bill.pay', {'total': '1,240.00 PKR'}), contains('\u20681,240.00 PKR\u2069'));
      expect(translate('en', 'bill.pay', {'total': '1,240.00 PKR'}), 'Pay 1,240.00 PKR');
    });

    test('isolates adjacent placeholders together, as one value', () {
      final key = ur.entries.firstWhere((e) => e.value.contains('}} {{')).key;
      final names = RegExp(r'\{\{(\w+)\}\}').allMatches(ur[key]!).map((m) => m.group(1)!).toList();
      final out = translate('ur', key, {for (final n in names) n: 'v$n'});
      // Exactly one opening isolate per run of adjacent placeholders, never one per value.
      final runs = RegExp(r'\{\{\w+\}\}(?: \{\{\w+\}\})*').allMatches(ur[key]!).length;
      expect('\u2068'.allMatches(out).length, runs);
    });
  });

  /// `money` and `moneyMinor` are the two places a float could sneak back into a
  /// codebase that banned them (ADR-006), so they get the same treatment
  /// `apps/web/src/lib/__tests__/minor.spec.ts` gives their web counterpart.
  group('money', () {
    test('groups thousands', () {
      expect(money('1234567.89'), '1,234,567.89');
      expect(money('999.00'), '999.00');
      expect(money('1000.00'), '1,000.00');
    });

    test('keeps the scale the server sent', () {
      // Not padded to two places: "1000" from a JPY total is ¥1,000, and adding
      // ".00" invents decimals that yen does not have.
      expect(money('1000'), '1,000');
      expect(money('1.234'), '1.234');
    });

    test('uses a Unicode minus, and accepts one', () {
      expect(money('-45.50'), '−45.50');
      expect(money('−45.50'), '−45.50');
    });

    test('appends the asset when asked', () {
      expect(money('12.00', asset: 'PKR'), '12.00 PKR');
    });

    test('passes junk through rather than rendering a confident zero', () {
      expect(money('abc'), 'abc');
      expect(money(''), '');
    });

    test('survives a value larger than 2^53', () {
      // The exact reason these take strings. `9007199254740993` is the first
      // integer a double cannot represent.
      expect(money('9007199254740993.00'), '9,007,199,254,740,993.00');
    });
  });

  group('moneyMinor', () {
    test('inserts the point at the asset scale', () {
      expect(moneyMinor('123456', scale: 2), '1,234.56');
      expect(moneyMinor('123456', scale: 0), '123,456');
      expect(moneyMinor('123456', scale: 3), '123.456');
    });

    test('pads a value shorter than its scale', () {
      expect(moneyMinor('5', scale: 2), '0.05');
      expect(moneyMinor('50', scale: 2), '0.50');
    });

    test('signs negatives', () {
      expect(moneyMinor('-2500', scale: 2), '−25.00');
    });

    test('does not lose precision past 2^53', () {
      expect(moneyMinor('900719925474099399', scale: 2), '9,007,199,254,740,993.99');
    });

    test('passes junk through', () {
      expect(moneyMinor('12.34'), '12.34');
    });
  });

  group('scaleFor', () {
    test('knows the zero-decimal currencies', () {
      expect(scaleFor('JPY'), 0);
      expect(scaleFor('KRW'), 0);
    });

    test('knows the three-decimal currencies', () {
      expect(scaleFor('KWD'), 3);
      expect(scaleFor('BHD'), 3);
    });

    test('defaults to two, case-insensitively', () {
      expect(scaleFor('pkr'), 2);
      expect(scaleFor('USD'), 2);
      expect(scaleFor('ZZZ'), 2);
    });
  });
}
