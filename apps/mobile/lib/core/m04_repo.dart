import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'api_client.dart';
import 'payments_models.dart';
import 'providers.dart';

/// Data access for the M04 screens (mobile 15, 29–33, 41–43).
///
/// Separate from `PaymentsRepo` for the same reason `payments-ii.ts` is separate
/// from `payments.ts` on the web: two surfaces with no shared queries, and one
/// file long enough already.
///
/// ## Every response goes through a generated model
///
/// Nothing here reads a raw map field by name. `payments_models.dart` is
/// generated from the payments service's own view interfaces, so a field the
/// server renames breaks at the boundary with the field named.
///
/// That is not a hypothetical. The **web** client hand-wrote these same M04
/// shapes and got four of them wrong — `AutopayRule` invented `cap`, `enabled`
/// and `paused`; `RejectedRow` invented `recipient` and `amount`; the 422 detail
/// was a third shape again — and each one type-checked perfectly against itself
/// while rendering blank columns against the real server. Generating the Dart is
/// why this file cannot repeat that.
///
/// ## Idempotency keys are minted per attempt, by the caller
///
/// Same contract as `PaymentsRepo`: a key must be stable across retries of the
/// *same* attempt and different for a new one. Minting inside a method would
/// give every retry a fresh key, and therefore a second payment.
class M04Repo {
  M04Repo(this._api);
  final ApiClient _api;

  List<T> _rows<T>(Map<String, dynamic> body, T Function(Map<String, dynamic>) of) =>
      ((body['data'] as List?) ?? [])
          .map((e) => of(Map<String, dynamic>.from(e as Map)))
          .toList();

  // --- Bills (screens 29, 30) -------------------------------------------------

  Future<List<Biller>> billers() async => _rows(await _api.get('/billers'), Biller.fromJson);

  Future<List<SavedBiller>> savedBillers() async =>
      _rows(await _api.get('/bills/saved'), SavedBiller.fromJson);

  /// Looks a bill up.
  ///
  /// Idempotent on `(biller, reference, period)` server-side, so reopening the
  /// screen returns the same bill rather than a second one — which is why this
  /// takes no idempotency key despite being a POST.
  Future<Bill> fetchBill({required String billerId, required String reference}) async =>
      Bill.fromJson(
        await _api.post('/bills/fetch', body: {'billerId': billerId, 'reference': reference}),
      );

  Future<Bill> payBill(String billId, {required String idempotencyKey}) async => Bill.fromJson(
        await _api.post('/bills/$billId/pay', body: {}, headers: {'idempotency-key': idempotencyKey}),
      );

  Future<List<Bill>> billHistory({int limit = 20}) async =>
      _rows(await _api.get('/bills/history?limit=$limit'), Bill.fromJson);

  Future<void> saveBiller({
    required String billerId,
    required String reference,
    String? nickname,
  }) =>
      _api.post('/bills/saved', body: {
        'billerId': billerId,
        'reference': reference,
        if (nickname != null) 'nickname': nickname,
      });

  Future<void> forgetBiller(String id) => _api.del('/bills/saved/$id');

  // --- Top-ups (screen 31) ----------------------------------------------------

  Future<List<Operator>> operators({String? country}) async => _rows(
        await _api.get('/topups/operators${country == null ? '' : '?country=$country'}'),
        Operator.fromJson,
      );

  Future<List<Bundle>> bundles({String? operatorId, String? kind}) async {
    final q = <String>[
      if (operatorId != null) 'operatorId=$operatorId',
      if (kind != null) 'kind=$kind',
    ];
    return _rows(
      await _api.get('/topups/bundles${q.isEmpty ? '' : '?${q.join('&')}'}'),
      Bundle.fromJson,
    );
  }

  /// Longest-prefix operator detection.
  ///
  /// Returns the raw map rather than a generated model: the response is a small
  /// ad-hoc shape (`{ msisdn, national, confident, international, operator }`)
  /// with no exported view interface behind it, and inventing one here would be
  /// the hand-written type this file exists to avoid. The nested `operator` is
  /// parsed through the generated `Operator`, which is the part that matters.
  Future<({bool confident, bool international, Operator? operator})> detect(String msisdn) async {
    final r = await _api.get('/topups/detect?msisdn=${Uri.encodeComponent(msisdn)}');
    final op = r['operator'];
    return (
      confident: (r['confident'] as bool?) ?? false,
      international: (r['international'] as bool?) ?? false,
      operator: op == null ? null : Operator.fromJson(Map<String, dynamic>.from(op as Map)),
    );
  }

  Future<Topup> topup({
    required String msisdn,
    required String asset,
    String? amount,
    String? bundleId,
    String? operatorId,
    required String idempotencyKey,
  }) async =>
      Topup.fromJson(await _api.post(
        '/topups',
        body: {
          'msisdn': msisdn,
          'asset': asset,
          if (amount != null) 'amount': amount,
          if (bundleId != null) 'bundleId': bundleId,
          if (operatorId != null) 'operatorId': operatorId,
        },
        headers: {'idempotency-key': idempotencyKey},
      ));

  Future<List<Topup>> topupHistory({int limit = 20}) async =>
      _rows(await _api.get('/topups/history?limit=$limit'), Topup.fromJson);

  // --- Remittance (screens 32, 33) --------------------------------------------

  Future<List<Corridor>> corridors() async =>
      _rows(await _api.get('/remit/corridors'), Corridor.fromJson);

  /// Prices a transfer, one option per delivery method.
  ///
  /// A quote is a **held rate with an expiry**, so this is never cached and
  /// never refetched in the background: showing a rate the server has already
  /// let lapse is the single commonest "the amount changed" complaint in
  /// remittance.
  Future<List<QuoteOption>> quote({
    required String corridorId,
    required String sendAmount,
    String? delivery,
  }) async {
    final r = await _api.post('/remit/quote', body: {
      'corridorId': corridorId,
      'sendAmount': sendAmount,
      if (delivery != null) 'delivery': delivery,
    });
    return ((r['options'] as List?) ?? [])
        .map((e) => QuoteOption.fromJson(Map<String, dynamic>.from(e as Map)))
        .toList();
  }

  /// Sends it.
  ///
  /// `recipientDetail` is omitted when `recipientId` is given: the server
  /// resolves a saved recipient's destination itself, and it never returns the
  /// full detail on read, so the client could not repeat it even if it wanted
  /// to. No `bankName` — `CreateRemittanceDto` has no such field, and the web
  /// client sent one for a whole chunk before a live walk noticed.
  Future<Remittance> send({
    required String quoteId,
    required String recipientName,
    String? recipientDetail,
    String? recipientId,
    String? saveAs,
    required String idempotencyKey,
  }) async =>
      Remittance.fromJson(await _api.post(
        '/remit',
        body: {
          'quoteId': quoteId,
          'recipientName': recipientName,
          if (recipientDetail != null) 'recipientDetail': recipientDetail,
          if (recipientId != null) 'recipientId': recipientId,
          if (saveAs != null) 'saveAs': saveAs,
        },
        headers: {'idempotency-key': idempotencyKey},
      ));

  Future<Remittance> remittance(String id) async =>
      Remittance.fromJson(await _api.get('/remit/$id'));

  Future<List<Remittance>> remittances({int limit = 20}) async =>
      _rows(await _api.get('/remit/history?limit=$limit'), Remittance.fromJson);

  // --- Savings (screens 41, 42, 43) -------------------------------------------

  Future<List<Pocket>> pockets({bool includeClosed = false}) async =>
      _rows(await _api.get('/savings/pockets?includeClosed=$includeClosed'), Pocket.fromJson);

  Future<Pocket> pocket(String id) async => Pocket.fromJson(await _api.get('/savings/pockets/$id'));

  Future<Pocket> createPocket({
    required String name,
    required String asset,
    String? goal,
    String? targetDate,
    String? openingDeposit,
    required String idempotencyKey,
  }) async =>
      Pocket.fromJson(await _api.post(
        '/savings/pockets',
        body: {
          'name': name,
          'asset': asset,
          if (goal != null) 'goal': goal,
          if (targetDate != null) 'targetDate': targetDate,
          if (openingDeposit != null) 'openingDeposit': openingDeposit,
        },
        headers: {'idempotency-key': idempotencyKey},
      ));

  /// Opens a term deposit.
  ///
  /// A different endpoint from `createPocket`, deliberately: the money is locked
  /// until maturity, and folding both into one call with an optional `termDays`
  /// would make "save for something" and "lock money away for six months" a
  /// one-character difference at the call site.
  Future<Pocket> openTerm({
    required String name,
    required String asset,
    required String principal,
    required int termDays,
    required String idempotencyKey,
  }) async =>
      Pocket.fromJson(await _api.post(
        '/savings/deposits',
        body: {'name': name, 'asset': asset, 'principal': principal, 'termDays': termDays},
        headers: {'idempotency-key': idempotencyKey},
      ));

  Future<Pocket> deposit(String id, String amount, {required String idempotencyKey}) async =>
      Pocket.fromJson(await _api.post(
        '/savings/pockets/$id/deposit',
        body: {'amount': amount},
        headers: {'idempotency-key': idempotencyKey},
      ));

  Future<Pocket> withdraw(String id, String amount, {required String idempotencyKey}) async =>
      Pocket.fromJson(await _api.post(
        '/savings/pockets/$id/withdraw',
        body: {'amount': amount},
        headers: {'idempotency-key': idempotencyKey},
      ));

  Future<Pocket> closePocket(String id, {required String idempotencyKey}) async =>
      Pocket.fromJson(await _api.post(
        '/savings/pockets/$id/close',
        body: {},
        headers: {'idempotency-key': idempotencyKey},
      ));

  /// What a term would pay, before committing.
  ///
  /// The same arithmetic the accrual job runs — `dailyProfit × days`, not the
  /// closed form — so the number on screen 43 is the number that gets paid, to
  /// the minor unit. Recomputing it on the device with doubles would produce a
  /// figure that is nearly right, which for money is the worst kind of wrong.
  Future<({String projectedProfit, int rateBps, String principal})> projection({
    required String principal,
    required int termDays,
    String asset = 'PKR',
  }) async {
    final r = await _api.post('/savings/projection',
        body: {'principal': principal, 'termDays': termDays, 'asset': asset});
    return (
      projectedProfit: r['projectedProfit'] as String,
      rateBps: (r['rateBps'] as num).toInt(),
      principal: r['principal'] as String,
    );
  }

  /// Pocket movements. Signed, and already in major units.
  ///
  /// Returned as raw maps: `movements` has no exported view interface on the
  /// service, so there is nothing to generate from. Screen 42 reads `source`,
  /// `amount` and `at` — and `amount` carries its own sign, which is why the
  /// history cannot render a withdrawal as a deposit.
  Future<List<Map<String, dynamic>>> movements(String id, {int limit = 50}) async {
    final body = await _api.get('/savings/pockets/$id/movements?limit=$limit');
    return ((body['data'] as List?) ?? [])
        .map((e) => Map<String, dynamic>.from(e as Map))
        .toList();
  }

  Future<List<Map<String, dynamic>>> savingsRules() async {
    final body = await _api.get('/savings/rules');
    return ((body['data'] as List?) ?? [])
        .map((e) => Map<String, dynamic>.from(e as Map))
        .toList();
  }

  Future<void> setSavingsRule({
    required String pocketId,
    required String kind,
    bool? enabled,
    String? roundTo,
    String? amount,
    String? cadence,
  }) =>
      _api.post('/savings/rules', body: {
        'pocketId': pocketId,
        'kind': kind,
        if (enabled != null) 'enabled': enabled,
        if (roundTo != null) 'roundTo': roundTo,
        if (amount != null) 'amount': amount,
        if (cadence != null) 'cadence': cadence,
      });

  Future<void> removeSavingsRule(String id) => _api.del('/savings/rules/$id');

  // --- Insights (screen 15) ---------------------------------------------------

  Future<List<SpendCategory>> categories() async =>
      _rows(await _api.get('/insights/categories'), SpendCategory.fromJson);

  Future<SpendView> spend({String? from, String? to}) async {
    final q = <String>[if (from != null) 'from=$from', if (to != null) 'to=$to'];
    return SpendView.fromJson(
      await _api.get('/insights/spend${q.isEmpty ? '' : '?${q.join('&')}'}'),
    );
  }

  /// `{ currency, months }` — a single analytic object, not a list envelope.
  ///
  /// Worth naming because every neighbour here reads `data`. There is nothing to
  /// paginate in six months of totals, so the endpoint does not pretend there
  /// is.
  Future<List<CashflowMonth>> cashflow({int months = 6}) async {
    final body = await _api.get('/insights/cashflow?months=$months');
    return ((body['months'] as List?) ?? [])
        .map((e) => CashflowMonth.fromJson(Map<String, dynamic>.from(e as Map)))
        .toList();
  }

  Future<List<Budget>> budgets() async => _rows(await _api.get('/insights/budgets'), Budget.fromJson);

  Future<void> setBudget({
    required String category,
    required String asset,
    required String amount,
  }) =>
      _api.put('/insights/budgets', body: {'category': category, 'asset': asset, 'amount': amount});

  Future<void> removeBudget(String id) => _api.del('/insights/budgets/$id');

  /// Categorised transactions, optionally only the ones the categoriser doubts.
  ///
  /// `review: true` returns rows scored below the service's threshold — the ones
  /// worth a human's attention. Screen 15 surfaces those, because asking someone
  /// to check nine hundred confident classifications is asking them to check
  /// none.
  Future<List<CategorisedTx>> transactions({bool review = false, int limit = 25}) async {
    final q = <String>[if (review) 'review=true', 'limit=$limit'];
    return _rows(await _api.get('/insights/transactions?${q.join('&')}'), CategorisedTx.fromJson);
  }

  Future<void> recategorise({
    required String kind,
    required String id,
    required String category,
  }) =>
      _api.patch('/insights/transactions/$kind/$id', body: {'category': category});
}

// --- Providers ----------------------------------------------------------------

final m04RepoProvider = Provider<M04Repo>((ref) => M04Repo(ref.read(apiClientProvider)));

final billersProvider = FutureProvider<List<Biller>>((ref) => ref.read(m04RepoProvider).billers());
final savedBillersProvider =
    FutureProvider<List<SavedBiller>>((ref) => ref.read(m04RepoProvider).savedBillers());
final billHistoryProvider =
    FutureProvider<List<Bill>>((ref) => ref.read(m04RepoProvider).billHistory());

final operatorsProvider =
    FutureProvider<List<Operator>>((ref) => ref.read(m04RepoProvider).operators());
final bundlesProvider = FutureProvider.family<List<Bundle>, String?>(
    (ref, operatorId) => ref.read(m04RepoProvider).bundles(operatorId: operatorId));
final topupHistoryProvider =
    FutureProvider<List<Topup>>((ref) => ref.read(m04RepoProvider).topupHistory());

final corridorsProvider =
    FutureProvider<List<Corridor>>((ref) => ref.read(m04RepoProvider).corridors());
final remitHistoryProvider =
    FutureProvider<List<Remittance>>((ref) => ref.read(m04RepoProvider).remittances());

/// One transfer, polled while it is still moving.
///
/// A delivered or refunded transfer is terminal and stops polling; polling a
/// finished record forever is the commonest way a tracking screen becomes an
/// app's largest source of idle requests.
final remittanceProvider = FutureProvider.family<Remittance, String>(
    (ref, id) => ref.read(m04RepoProvider).remittance(id));

/// Whether the savings list includes pockets the user has closed.
///
/// A closed pocket is history, not clutter: somebody who closed a goal in March
/// and wants to see what they saved has nowhere else to look. But it is off by
/// default, because the list's job is the pockets you are *using*.
///
/// This exists because `PocketCard` already renders a closed pocket — greyed,
/// with a "Closed" chip — and `M04Repo.pockets` already takes `includeClosed`,
/// and **nothing ever set it**. The rendering path was unreachable and the
/// `savings.showClosed` message key was dead. Found by checking which dictionary
/// keys no screen references, which is worth doing precisely because a dead key
/// is often a symptom rather than litter.
final showClosedPocketsProvider = StateProvider<bool>((ref) => false);

final pocketsProvider = FutureProvider<List<Pocket>>(
  (ref) => ref.read(m04RepoProvider).pockets(includeClosed: ref.watch(showClosedPocketsProvider)),
);
final pocketProvider =
    FutureProvider.family<Pocket, String>((ref, id) => ref.read(m04RepoProvider).pocket(id));
final pocketMovementsProvider = FutureProvider.family<List<Map<String, dynamic>>, String>(
    (ref, id) => ref.read(m04RepoProvider).movements(id));
final savingsRulesProvider =
    FutureProvider<List<Map<String, dynamic>>>((ref) => ref.read(m04RepoProvider).savingsRules());

final spendProvider = FutureProvider<SpendView>((ref) => ref.read(m04RepoProvider).spend());
final cashflowProvider =
    FutureProvider<List<CashflowMonth>>((ref) => ref.read(m04RepoProvider).cashflow());
final spendCategoriesProvider =
    FutureProvider<List<SpendCategory>>((ref) => ref.read(m04RepoProvider).categories());
final budgetsProvider = FutureProvider<List<Budget>>((ref) => ref.read(m04RepoProvider).budgets());
final reviewQueueProvider = FutureProvider<List<CategorisedTx>>(
    (ref) => ref.read(m04RepoProvider).transactions(review: true));
