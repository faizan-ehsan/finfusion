import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'api_client.dart';
import 'payments_models.dart';
import 'providers.dart';

/// Data access for the M03 payment screens (mobile 18–28).
///
/// ## Every response goes through a generated model
///
/// Nothing here reads a raw map field by name. The models in
/// `payments_models.dart` are generated from the payments service's own
/// interfaces, so a field the server renames breaks at the boundary with the
/// field named — rather than surfacing three screens away as a blank label.
/// That is the whole lesson of P3.9, where eleven hand-written field names
/// disagreed with the API and no type checker could see it.
///
/// ## Idempotency keys are minted per attempt, by the caller
///
/// A key must be stable across retries of the *same* attempt and different for a
/// new one. Minting inside a method would give every retry a fresh key — and
/// therefore a second payment — which is exactly what the header exists to
/// prevent.
class PaymentsRepo {
  PaymentsRepo(this._api);
  final ApiClient _api;

  List<T> _rows<T>(Map<String, dynamic> body, T Function(Map<String, dynamic>) of) =>
      ((body['data'] as List?) ?? [])
          .map((e) => of(Map<String, dynamic>.from(e as Map)))
          .toList();

  // --- People ---------------------------------------------------------------

  /// Resolves a handle to a named person *before* anything is confirmed — the
  /// internal equivalent of a bank title fetch. A mistyped @tag caught here is a
  /// payment that never has to be recalled.
  Future<ResolvedRecipient> resolve(String handle) async =>
      ResolvedRecipient.fromJson(await _api.get('/payments/resolve?handle=${Uri.encodeQueryComponent(handle)}'));

  Future<List<Counterparty>> favorites() async =>
      _rows(await _api.get('/payments/favorites'), Counterparty.fromJson);

  Future<List<Counterparty>> recents() async =>
      _rows(await _api.get('/payments/recents'), Counterparty.fromJson);

  // --- Sending --------------------------------------------------------------

  Future<Payment> send({
    required String to,
    required String asset,
    required String amount,
    String? note,
    required String idempotencyKey,
  }) async =>
      Payment.fromJson(await _api.post(
        '/payments/p2p',
        body: {'to': to, 'asset': asset, 'amount': amount, if (note != null && note.isNotEmpty) 'note': note},
        headers: {'idempotency-key': idempotencyKey},
      ));

  /// Sends a received payment back. No key: the server derives one from the
  /// payment id, so pressing twice replays the first refund.
  Future<Payment> refund(String paymentId) async =>
      Payment.fromJson(await _api.post('/payments/$paymentId/refund'));

  // --- Requests and splits --------------------------------------------------

  /// `from`, not `to` — a request asks money *from* people. The web client had
  /// this backwards and every submit 400'd for the length of a phase.
  Future<MoneyRequest> request({
    required List<String> from,
    required String asset,
    required String amount,
    String? note,
    required String idempotencyKey,
  }) async =>
      MoneyRequest.fromJson(await _api.post(
        '/payments/request',
        body: {'from': from, 'asset': asset, 'amount': amount, if (note != null && note.isNotEmpty) 'note': note},
        headers: {'idempotency-key': idempotencyKey},
      ));

  Future<MoneyRequest> split({
    required List<String> handles,
    required String asset,
    required String total,
    String method = 'even',
    Map<String, String> amounts = const {},
    Map<String, int> shares = const {},
    bool includeMe = true,
    String? note,
    required String idempotencyKey,
  }) async =>
      MoneyRequest.fromJson(await _api.post(
        '/payments/split',
        body: {
          'participants': [
            for (final h in handles)
              {
                'from': h,
                if (method == 'custom') 'amount': amounts[h] ?? '0',
                if (method == 'shares') 'shares': shares[h] ?? 1,
              },
          ],
          'asset': asset,
          'total': total,
          'method': method,
          // A custom split already contains the organiser's share in the typed
          // numbers, so adding a head would double-count them.
          if (method != 'custom') 'includeMe': includeMe,
          if (note != null && note.isNotEmpty) 'note': note,
        },
        headers: {'idempotency-key': idempotencyKey},
      ));

  Future<List<MoneyRequest>> requests({String? direction}) async => _rows(
        await _api.get('/payments/requests${direction == null ? '' : '?direction=$direction'}'),
        MoneyRequest.fromJson,
      );

  Future<MoneyRequest> requestOne(String id) async =>
      MoneyRequest.fromJson(await _api.get('/payments/requests/$id'));

  Future<void> payRequest(String id) => _api.post('/payments/requests/$id/pay');
  Future<void> declineRequest(String id) => _api.post('/payments/requests/$id/decline');
  Future<void> cancelRequest(String id) => _api.post('/payments/requests/$id/cancel');
  Future<void> remindRequest(String id) => _api.post('/payments/requests/$id/remind');

  // --- Payment links --------------------------------------------------------

  Future<PaymentLink> createLink({
    required String asset,
    String? amount,
    bool reusable = false,
    String? title,
    required String idempotencyKey,
  }) async =>
      PaymentLink.fromJson(await _api.post(
        '/links',
        body: {
          'asset': asset,
          if (amount != null && amount.isNotEmpty) 'amount': amount,
          'reusable': reusable,
          if (title != null && title.isNotEmpty) 'title': title,
        },
        headers: {'idempotency-key': idempotencyKey},
      ));

  Future<List<PaymentLink>> links() async => _rows(await _api.get('/links?limit=50'), PaymentLink.fromJson);

  /// One link, selected from the list.
  ///
  /// There is no owner endpoint for a single link: `GET /links/{uuid}` falls
  /// through to the *public* `GET /links/:token` route, matches no token, and
  /// 404s. The list already returns the complete owner view, so nothing is lost.
  Future<PaymentLink?> link(String id) async {
    final all = await links();
    for (final l in all) {
      if (l.linkId == id) return l;
    }
    return null;
  }

  Future<void> cancelLink(String id) => _api.del('/links/$id');

  // --- Bank rails -----------------------------------------------------------

  Future<Map<String, dynamic>> myIban() => _api.get('/transfers/bank/my-iban');

  Future<TitleFetch> titleFetch(String iban) async =>
      TitleFetch.fromJson(await _api.post('/transfers/bank/title-fetch', body: {'iban': iban}));

  Future<BankQuote> bankQuote(String asset, String amount) async =>
      BankQuote.fromJson(await _api.get('/transfers/bank/quote?asset=$asset&amount=$amount'));

  Future<Transfer> sendBank({
    required String iban,
    required String asset,
    required String amount,
    required String rail,
    String? note,
    String? confirmedTitle,
    required String idempotencyKey,
  }) async =>
      Transfer.fromJson(await _api.post(
        '/transfers/bank',
        body: {
          'iban': iban,
          'asset': asset,
          'amount': amount,
          'rail': rail,
          if (note != null && note.isNotEmpty) 'note': note,
          if (confirmedTitle != null) 'confirmedTitle': confirmedTitle,
        },
        headers: {'idempotency-key': idempotencyKey},
      ));

  Future<List<Transfer>> transfers() async =>
      _rows(await _api.get('/transfers?limit=50'), Transfer.fromJson);

  Future<Transfer> transfer(String id) async => Transfer.fromJson(await _api.get('/transfers/$id'));

  /// Only possible while `initiated` — past that the rail holds the instruction.
  Future<Transfer> cancelTransfer(String id) async =>
      Transfer.fromJson(await _api.post('/transfers/$id/cancel'));

  // --- Scheduled ------------------------------------------------------------

  Future<Schedule> createSchedule(Map<String, dynamic> body, String idempotencyKey) async =>
      Schedule.fromJson(await _api.post('/scheduled', body: body, headers: {'idempotency-key': idempotencyKey}));

  Future<List<Schedule>> schedules() async =>
      _rows(await _api.get('/scheduled?limit=50'), Schedule.fromJson);

  Future<Schedule> updateSchedule(String id, Map<String, dynamic> body) async =>
      Schedule.fromJson(await _api.patch('/scheduled/$id', body: body));

  Future<void> cancelSchedule(String id) => _api.del('/scheduled/$id');

  /// What a schedule has actually done — fired, failed, and why.
  ///
  /// Left as maps rather than a generated model: `/scheduled/:id/runs` has no
  /// exported TS interface for `gen-dart-models.mjs` to read, and inventing a
  /// Dart class for a shape nothing guarantees is exactly the guessing that put
  /// eleven wrong field names in the web client.
  Future<List<Map<String, dynamic>>> scheduleRuns(String id) async {
    final r = await _api.get('/scheduled/$id/runs');
    final rows = (r['rows'] ?? r['items'] ?? r['data']) as List?;
    return (rows ?? []).map((e) => Map<String, dynamic>.from(e as Map)).toList();
  }

  // --- Activity -------------------------------------------------------------

  Future<List<ActivityItem>> activity({int limit = 25}) async =>
      _rows(await _api.get('/activity?limit=$limit'), ActivityItem.fromJson);

  /// One page of the feed, newest first, and the cursor for the next (mobile screen 13).
  Future<({List<ActivityItem> rows, String? next})> activityPage({int limit = 25, String? cursor}) async {
    final body = await _api.get(
        Uri(path: '/activity', queryParameters: {'limit': '$limit', if (cursor != null) 'cursor': cursor}).toString());
    final meta = body['meta'];
    return (rows: _rows(body, ActivityItem.fromJson), next: meta is Map ? meta['nextCursor'] as String? : null);
  }

  Future<ActivityItem> activityOne(String id) async =>
      ActivityItem.fromJson(await _api.get('/activity/$id'));
}

/// Not generated: `resolveRecipient` lives in user-profile, outside the set of
/// interfaces the generator reads. Hand-written *and* small enough to check
/// against the endpoint by eye — the fields are exactly what `/payments/resolve`
/// returns.
class ResolvedRecipient {
  const ResolvedRecipient({
    required this.userId,
    required this.displayName,
    this.tag,
    this.avatarKey,
    required this.matchedOn,
  });
  final String userId;
  final String displayName;
  final String? tag;
  final String? avatarKey;
  final String matchedOn;

  factory ResolvedRecipient.fromJson(Map<String, dynamic> j) => ResolvedRecipient(
        userId: j['userId'] as String,
        displayName: j['displayName'] as String,
        tag: j['tag'] as String?,
        avatarKey: j['avatarKey'] as String?,
        matchedOn: j['matchedOn'] as String? ?? 'tag',
      );
}

/// `bankName`, not `bank` — the web client declared the latter and rendered a
/// blank bank on the one screen whose job is confirming who you are paying.
class TitleFetch {
  const TitleFetch({
    required this.iban,
    required this.formatted,
    required this.title,
    required this.bankName,
    required this.internal,
  });
  final String iban, formatted, title, bankName;
  final bool internal;

  factory TitleFetch.fromJson(Map<String, dynamic> j) => TitleFetch(
        iban: j['iban'] as String,
        formatted: j['formatted'] as String,
        title: j['title'] as String,
        bankName: j['bankName'] as String? ?? '',
        internal: j['internal'] as bool? ?? false,
      );
}

/// `rails`, not `options`; and a rail carries `maxUsd` rather than an
/// `available` flag. The web client had both wrong, which left every rail
/// permanently disabled and bank transfers impossible to send.
class BankQuote {
  const BankQuote({required this.asset, required this.amount, required this.rails});
  final String asset, amount;
  final List<RailOption> rails;

  factory BankQuote.fromJson(Map<String, dynamic> j) => BankQuote(
        asset: j['asset'] as String,
        amount: j['amount'] as String,
        rails: ((j['rails'] as List?) ?? [])
            .map((e) => RailOption.fromJson(Map<String, dynamic>.from(e as Map)))
            .toList(),
      );
}

class RailOption {
  const RailOption({
    required this.rail,
    required this.label,
    required this.description,
    required this.fee,
    required this.total,
    required this.etaSeconds,
    required this.maxUsd,
  });
  final String rail, label, description, fee, total, maxUsd;
  final int etaSeconds;

  /// Whether this rail can carry `amount`. Derived, because the server states a
  /// ceiling rather than a yes/no.
  bool fits(String amount) {
    final a = double.tryParse(amount);
    final max = double.tryParse(maxUsd);
    return a != null && max != null && a <= max;
  }

  factory RailOption.fromJson(Map<String, dynamic> j) => RailOption(
        rail: j['rail'] as String,
        label: j['label'] as String? ?? '',
        description: j['description'] as String? ?? '',
        fee: j['fee'] as String,
        total: j['total'] as String,
        etaSeconds: (j['etaSeconds'] as num?)?.toInt() ?? 0,
        maxUsd: j['maxUsd'] as String? ?? '0',
      );
}

final paymentsRepoProvider = Provider<PaymentsRepo>((ref) => PaymentsRepo(ref.read(apiClientProvider)));

final activityProvider = FutureProvider<List<ActivityItem>>((ref) => ref.read(paymentsRepoProvider).activity());

/// One movement, for the transaction detail screen (mobile screen 14).
final activityItemProvider =
    FutureProvider.autoDispose.family<ActivityItem, String>((ref, id) => ref.read(paymentsRepoProvider).activityOne(id));
final contactsProvider = FutureProvider<List<Counterparty>>((ref) async {
  final repo = ref.read(paymentsRepoProvider);
  final favourites = await repo.favorites();
  final recents = await repo.recents();
  // Favourites first, then recents that are not already starred — one list, no
  // duplicates, and the starred people where they are easiest to reach.
  final seen = favourites.map((c) => c.userId).toSet();
  return [...favourites, ...recents.where((c) => !seen.contains(c.userId))];
});
final linksProvider = FutureProvider<List<PaymentLink>>((ref) => ref.read(paymentsRepoProvider).links());
final schedulesProvider = FutureProvider<List<Schedule>>((ref) => ref.read(paymentsRepoProvider).schedules());
final transfersProvider = FutureProvider<List<Transfer>>((ref) => ref.read(paymentsRepoProvider).transfers());

/// A fresh idempotency key per attempt, stable across retries of that attempt.
String newIdempotencyKey(String prefix) =>
    '$prefix-${DateTime.now().microsecondsSinceEpoch}-${DateTime.now().hashCode.toRadixString(36)}';
