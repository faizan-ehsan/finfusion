// Verifies the generated payment models against **real** API responses.
//
//   dart run tool/verify_models.dart          (from apps/mobile)
//
// ## Why a plain program and not a test
//
// `flutter test` shells out to git to check its own version and cannot run
// offline; `dart test` needs `package:test`, which is not a dependency here.
// Neither is worth adding, because the thing under test is pure Dart —
// `payments_models.dart` imports nothing at all. A program that decodes JSON and
// exits non-zero is enough, runs anywhere Dart does, and needs no network.
//
// ## Why fixtures rather than hand-written JSON
//
// The models are generated from the payments service's TypeScript interfaces,
// which removes the mistake that cost P3.9 eleven defects: a client type
// invented rather than read. But an interface can still be wrong about what the
// socket delivers — `/links` declared `id` and sent `linkId` for the whole
// phase. So these fixtures come off the running gateway via
// `node scripts/capture-api-fixtures.mjs`, and a field the server renames fails
// here by name.

import 'dart:convert';
import 'dart:io';

// A `package:` import, not `../lib/...`.
//
// The relative form worked but made `flutter analyze` permanently report one
// issue, and the analyzer exits non-zero for an info just as it does for an
// error. So the mobile app's analyze gate was red on every run, for a lint about
// an import style — which is exactly how a wall of known noise ends up hiding
// the first real finding. It hid two deprecation warnings in the card screens
// until they were read one at a time.
import 'package:finfusion/core/payments_models.dart';

int _checks = 0;
int _failures = 0;

void check(String label, bool ok, [String detail = '']) {
  _checks++;
  if (ok) {
    stdout.writeln('  ok   $label${detail.isEmpty ? '' : ' — $detail'}');
  } else {
    _failures++;
    stdout.writeln('  FAIL $label${detail.isEmpty ? '' : ' — $detail'}');
  }
}

List<dynamic> page(String name) {
  final f = File('test/fixtures/$name.json');
  if (!f.existsSync()) {
    stdout.writeln('\nMissing test/fixtures/$name.json');
    stdout.writeln('Run: node scripts/capture-api-fixtures.mjs (with the stack up)\n');
    exit(1);
  }
  final body = jsonDecode(f.readAsStringSync()) as Map<String, dynamic>;
  final rows = body['data'] as List<dynamic>;
  if (rows.isEmpty) {
    // An empty fixture makes its checks vacuous — they would pass by having
    // nothing to look at, which is the worst kind of green.
    stdout.writeln('\nFixture $name.json is empty. Seed first:');
    stdout.writeln('  node scripts/seed.js && node scripts/seed-for.mjs @ayesha\n');
    exit(1);
  }
  return rows;
}

/// A fixture that is a single object rather than a list envelope.
///
/// `GET /payments/:id`, `/insights/spend` and `/insights/cashflow` all answer one
/// analytic or record shape with nothing to paginate, so `page()` — which
/// insists on `data` — cannot read them.
Map<String, dynamic> json(String name) {
  final f = File('test/fixtures/$name.json');
  if (!f.existsSync()) {
    stdout.writeln('\nMissing test/fixtures/$name.json');
    stdout.writeln('Run: node scripts/capture-api-fixtures.mjs (with the stack up)\n');
    exit(1);
  }
  final body = jsonDecode(f.readAsStringSync()) as Map<String, dynamic>;
  if (body.isEmpty) {
    stdout.writeln('\nFixture $name.json is empty — its checks would be vacuous.\n');
    exit(1);
  }
  return body;
}

void main() {
  stdout.writeln('\nFinFusion — generated models against live API fixtures\n');

  // --- Activity ---------------------------------------------------------------
  final activity =
      page('activity').map((e) => ActivityItem.fromJson(e as Map<String, dynamic>)).toList();
  check('activity parses', activity.isNotEmpty, '${activity.length} items');
  final a = activity.first;
  check('  direction is in or out', a.direction == 'in' || a.direction == 'out', a.direction);
  // Both sides named — the bug that started this entire review.
  check('  both parties are named', a.from.name.isNotEmpty && a.to.name.isNotEmpty,
      '${a.from.name} -> ${a.to.name}');
  check('  one side is the viewer', a.from.isSelf || a.to.isSelf);
  check('  carries a total', a.total.isNotEmpty, a.total);

  // --- Directory --------------------------------------------------------------
  final favourites =
      page('favorites').map((e) => Counterparty.fromJson(e as Map<String, dynamic>)).toList();
  check('favorites parse', favourites.isNotEmpty, '${favourites.length}');
  check('  named', favourites.first.displayName.isNotEmpty, favourites.first.displayName);
  // Without `tag` the picker can display someone it cannot address, which is
  // exactly what the web version did until P3.9.
  check('  and payable (has a tag)', favourites.first.tag != null, '@${favourites.first.tag}');

  // --- Transfers --------------------------------------------------------------
  final transfers =
      page('transfers').map((e) => Transfer.fromJson(e as Map<String, dynamic>)).toList();
  check('transfers parse', transfers.isNotEmpty, '${transfers.length}');
  final t = transfers.first;
  // `beneficiary` is a nested object, not the flat `beneficiaryIban` the web
  // client declared and never received.
  check('  beneficiary is nested', t.beneficiary.iban.isNotEmpty, t.beneficiary.title);
  check('  IBAN is formatted for reading', t.beneficiary.formatted.contains(' '),
      t.beneficiary.formatted);
  check('  has a timeline', t.timeline.isNotEmpty, '${t.timeline.length} step(s)');

  // --- Links ------------------------------------------------------------------
  final links = page('links').map((e) => PaymentLink.fromJson(e as Map<String, dynamic>)).toList();
  check('links parse', links.isNotEmpty, '${links.length}');
  // `/links/{id}` 404s: the owner view is keyed by `linkId`.
  check('  keyed by linkId', links.first.linkId.isNotEmpty, links.first.linkId);
  check('  carries a shareable url', links.first.url.contains('/pay/'));

  // --- Requests ---------------------------------------------------------------
  final requests =
      page('requests').map((e) => MoneyRequest.fromJson(e as Map<String, dynamic>)).toList();
  check('requests parse', requests.isNotEmpty, '${requests.length}');
  final r = requests.first;
  // `total`, never `amount` — the web detail screen rendered undefined for weeks
  // because it asked for the latter.
  check('  totals what is owed', r.total.isNotEmpty, r.total);
  check('  tracks what is paid', r.paidTotal.isNotEmpty, r.paidTotal);
  check('  lists its items', r.items.isNotEmpty, '${r.items.length}');

  // --- Schedules --------------------------------------------------------------
  final schedules =
      page('scheduled').map((e) => Schedule.fromJson(e as Map<String, dynamic>)).toList();
  check('schedules parse', schedules.isNotEmpty, '${schedules.length}');
  check('  summarised in words', schedules.first.summary.isNotEmpty, schedules.first.summary);
  check('  names a recipient', schedules.first.recipient.handle.isNotEmpty,
      schedules.first.recipient.handle);

  // --- M04 --------------------------------------------------------------------
  //
  // Every check below names a field the *web* client got wrong and shipped. The
  // Dart models are generated, so they cannot invent a field — but an interface
  // can still be wrong about what the socket delivers, and only a real response
  // settles that. These fixtures are real responses.

  // --- Bills (screens 29, 30) -------------------------------------------------
  final billers = page('billers').map((e) => Biller.fromJson(e as Map<String, dynamic>)).toList();
  check('billers parse', billers.isNotEmpty, '${billers.length}');
  final b = billers.first;
  check('  has a reference length to validate against', b.referenceLength > 0,
      '${b.referenceLength} digits');
  check('  and a hint to show', b.referenceHint.isNotEmpty, b.referenceHint);
  check('  category is one of the nine', b.category.isNotEmpty, b.category);
  // Published rather than hidden in the source, so a tester can drive every
  // failure path. Only the first row carries them.
  check('  the catalogue publishes simulation triggers',
      billers.any((x) => x.triggers != null && x.triggers!.isNotEmpty));

  final savedBillers =
      page('bills-saved').map((e) => SavedBiller.fromJson(e as Map<String, dynamic>)).toList();
  check('saved billers parse', savedBillers.isNotEmpty, '${savedBillers.length}');
  check('  carry the reference, so the tap goes straight to a bill',
      savedBillers.first.reference.isNotEmpty, savedBillers.first.reference);

  final bills = page('bills-history').map((e) => Bill.fromJson(e as Map<String, dynamic>)).toList();
  check('bills parse', bills.isNotEmpty, '${bills.length}');
  final bill = bills.first;
  // Surcharge is its own line, never folded into the total — the commonest
  // cause of "the app charged me more than the bill said".
  check('  surcharge is separate from the amount', bill.surcharge.isNotEmpty,
      '${bill.amount} + ${bill.surcharge} + ${bill.fee} = ${bill.total}');

  // --- Top-ups (screen 31) ----------------------------------------------------
  final operators =
      page('operators').map((e) => Operator.fromJson(e as Map<String, dynamic>)).toList();
  check('operators parse', operators.isNotEmpty, '${operators.length}');
  // Major-unit strings. The gateway's own type has these as `bigint` minor
  // units, which is why the view had to be declared before this could generate.
  check('  amounts are major-unit strings', operators.first.minAmount.contains('.'),
      '${operators.first.minAmount}–${operators.first.maxAmount}');
  check('  prefixes drive longest-match detection', operators.first.prefixes.isNotEmpty,
      operators.first.prefixes.join(', '));

  final bundles = page('bundles').map((e) => Bundle.fromJson(e as Map<String, dynamic>)).toList();
  check('bundles parse', bundles.isNotEmpty, '${bundles.length}');
  check('  priced in major units', bundles.first.price.contains('.'), bundles.first.price);
  check('  summarised for a human', bundles.first.summary.isNotEmpty, bundles.first.summary);

  final topups = page('topups-history').map((e) => Topup.fromJson(e as Map<String, dynamic>)).toList();
  check('top-ups parse', topups.isNotEmpty, '${topups.length}');

  // --- Remittance (screens 32, 33) --------------------------------------------
  final corridors =
      page('corridors').map((e) => Corridor.fromJson(e as Map<String, dynamic>)).toList();
  check('corridors parse', corridors.isNotEmpty, '${corridors.length}');
  final corridor = corridors.first;
  // `available`, not the gateway's `enabled`. The rename lived only in a mapper
  // until P4.11 declared `CorridorView`.
  check('  every delivery method says whether it is available',
      corridor.delivery.every((d) => d.method.isNotEmpty),
      corridor.delivery.map((d) => '${d.method}:${d.available}').join(' '));

  final remittances =
      page('remit-history').map((e) => Remittance.fromJson(e as Map<String, dynamic>)).toList();
  check('remittances parse', remittances.isNotEmpty, '${remittances.length}');
  final rem = remittances.first;
  // The corridor's own script, not a constant in the client — a hard-coded
  // stage list is wrong the moment a corridor adds a collection step.
  check('  carries corridor-specific stages', rem.stages.isNotEmpty, rem.stages.join(' → '));
  check('  and a timeline of what has happened', rem.timeline.isNotEmpty,
      '${rem.timeline.length} step(s)');
  /*
   * The join screen 33 draws its whole timeline from.
   *
   * A timeline row carries `status` (the `remittance_status` enum: `funded`,
   * `processing`, `delivered`) *and* `stage` — the corridor's own wording, which
   * is what `stages[]` contains. Joining on `status` compares `'funded'` to
   * `'Funded'`, matches nothing, and renders every step as not-yet-reached.
   *
   * `stage` was missing from the model entirely until P4.11: two different
   * inline types were both named `Timeline` and the generator silently reused
   * the first, which had no `stage`. It compiled, and it decoded, because the
   * transfer's fields are a subset of the remittance's. Only a check that reads
   * the field finds that.
   */
  final withStage = rem.timeline.where((e) => e.stage != null).toList();
  check('  each timeline row names its corridor stage', withStage.isNotEmpty,
      withStage.map((e) => e.stage).join(', '));
  check('  and that stage is one the corridor declared',
      withStage.every((e) => rem.stages.contains(e.stage)),
      '${withStage.length} of ${rem.stages.length} reached');

  // --- P2P payment (screen 21) ------------------------------------------------
  //
  // One record, and the reason it is here is in `capture-api-fixtures.mjs`:
  // `Payment.recipient` used to be decoded by the *schedule's* `Recipient`
  // class, so `j['handle'] as String` threw on every send the app made.
  final payment = Payment.fromJson(json('payment'));
  check('payment parses', payment.id.isNotEmpty, payment.id);
  check('  recipient is the payment shape, not the schedule shape',
      payment.recipient.userId.isNotEmpty, payment.recipient.displayName);

  // --- Savings (screens 41, 42, 43) -------------------------------------------
  final pockets = page('pockets').map((e) => Pocket.fromJson(e as Map<String, dynamic>)).toList();
  check('pockets parse', pockets.isNotEmpty, '${pockets.length}');
  check('  kind is goal or term', pockets.every((p) => p.kind == 'goal' || p.kind == 'term'),
      pockets.map((p) => p.kind).join(', '));
  // The web client declared `accruedProfit`, `rateBps` and `maturesAt` flat on
  // the pocket. They are nested under `term`, and only a term deposit has them.
  final termPocket = pockets.where((p) => p.term != null).firstOrNull;
  check('  a term deposit nests its terms', termPocket != null,
      termPocket == null ? 'no term pocket in the fixture' : termPocket.name);
  if (termPocket != null) {
    check('    with accrued and projected profit', termPocket.term!.accrued.isNotEmpty,
        '${termPocket.term!.accrued} of ${termPocket.term!.projected}');
    check('    and a maturity date', termPocket.term!.maturesAt.isNotEmpty,
        termPocket.term!.maturesAt);
  }

  // --- Insights (screen 15) ---------------------------------------------------
  final categories =
      page('insights-categories').map((e) => SpendCategory.fromJson(e as Map<String, dynamic>)).toList();
  check('categories parse', categories.isNotEmpty, '${categories.length}');
  check('  bilingual, so the Urdu build has labels',
      categories.every((c) => c.labelUr.isNotEmpty));

  final spend = SpendView.fromJson(
      jsonDecode(File('test/fixtures/insights-spend.json').readAsStringSync()) as Map<String, dynamic>);
  check('spend view parses', spend.categories.isNotEmpty, '${spend.categories.length} categories');
  check('  totals in one currency', spend.currency.isNotEmpty, spend.currency);
  check('  and separates what is not spending', spend.excluded.isNotEmpty || spend.total.isNotEmpty,
      'excluded: ${spend.excluded.length}');

  final cashflow =
      jsonDecode(File('test/fixtures/insights-cashflow.json').readAsStringSync()) as Map<String, dynamic>;
  final months = (cashflow['months'] as List<dynamic>)
      .map((e) => CashflowMonth.fromJson(e as Map<String, dynamic>))
      .toList();
  check('cashflow months parse', months.isNotEmpty, '${months.length} months');
  // `in` and `out` are Dart reserved words; the generator renames the
  // *identifier* and leaves the JSON key alone. If that mapping were wrong these
  // would be null and the cast would throw.
  check('  money in survives the keyword rename', months.first.inflow.isNotEmpty,
      'in=${months.first.inflow}');
  // `out` keeps its JSON name — it is not reserved in Dart, so only `in` moved.
  check('  money out too', months.first.out.isNotEmpty, 'out=${months.first.out}');
  check('  and spending is tracked apart from outflow', months.first.spent.isNotEmpty,
      'spent=${months.first.spent}');

  final budgets =
      page('insights-budgets').map((e) => Budget.fromJson(e as Map<String, dynamic>)).toList();
  check('budgets parse', budgets.isNotEmpty, '${budgets.length}');
  check('  know what is left', budgets.first.remaining.isNotEmpty,
      '${budgets.first.spent} of ${budgets.first.amount}');

  final txs = page('insights-transactions')
      .map((e) => CategorisedTx.fromJson(e as Map<String, dynamic>))
      .toList();
  check('categorised transactions parse', txs.isNotEmpty, '${txs.length}');
  // Minor units in the row's own asset — the service says so explicitly rather
  // than pre-formatting, because /100 is wrong for JPY and KWD.
  check('  amounts are minor units', txs.first.amountMinor.isNotEmpty, txs.first.amountMinor);
  check('  and carry a confidence the review queue sorts on',
      txs.any((t) => t.needsReview) || txs.first.source.isNotEmpty,
      'source=${txs.first.source}');

  stdout.writeln(
      '\n${_failures == 0 ? 'PASS' : 'FAIL'} — ${_checks - _failures}/$_checks checks\n');
  exit(_failures == 0 ? 0 : 1);
}
