import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'api_client.dart';
import 'card_models.dart';
import 'providers.dart';

/// Data access for the M05 card screens (mobile 34-39).
///
/// Its own file, alongside `M04Repo` and `PaymentsRepo`, for the reason the
/// services are split: cards are a different service on a different port behind
/// the same gateway, and one repository holding four domains is a file nobody
/// opens without dread.
///
/// ## Every response goes through a generated model
///
/// `card_models.dart` is generated from the card service's own view interfaces
/// by `scripts/gen-dart-models.mjs`. Nothing here reads a raw map key.
///
/// Those interfaces did not exist until this repository needed them — the
/// service returned inferred object literals — and declaring them immediately
/// caught two shapes that had been written from the lifecycle description rather
/// than the database (`refunded`/`charged_back` for a status set that has
/// neither, `placed` for what the enum calls `ordered`). That is the P3.9 class
/// of bug, found in the service instead of on a screen.
///
/// ## Idempotency keys are minted per attempt, by the caller
///
/// Same contract as the other two repositories: stable across retries of one
/// attempt, different for a new one. Minting inside a method would give every
/// retry a fresh key and therefore a second card.
class CardsRepo {
  CardsRepo(this._api);
  final ApiClient _api;

  List<T> _rows<T>(Map<String, dynamic> body, T Function(Map<String, dynamic>) of) =>
      ((body['data'] as List?) ?? [])
          .map((e) => of(Map<String, dynamic>.from(e as Map)))
          .toList();

  // --- The wallet of cards (screens 34, 35) -----------------------------------

  Future<List<Card>> cards() async => _rows(await _api.get('/cards'), Card.fromJson);

  /// Issues a card.
  ///
  /// The response carries the PAN and CVV **once**, which is why it is not a
  /// `Card`: `IssuedCard` is `Card` plus the two secrets, and they exist only in
  /// the create screen's own state for as long as that screen does. Nothing here
  /// caches it, and nothing should.
  Future<IssuedCard> create({
    required String type,
    required String asset,
    String? label,
    String? artKey,
    String? merchantLock,
    required String idempotencyKey,
  }) async =>
      IssuedCard.fromJson(await _api.post(
        '/cards',
        body: {
          'type': type,
          'asset': asset,
          if (label != null) 'label': label,
          if (artKey != null) 'artKey': artKey,
          if (merchantLock != null) 'merchantLock': merchantLock,
        },
        headers: {'idempotency-key': idempotencyKey},
      ));

  // --- One card (screens 36, 37) ----------------------------------------------

  Future<CardDetail> detail(String id) async =>
      CardDetail.fromJson(await _api.get('/cards/$id'));

  /// The PAN and CVV, behind step-up.
  ///
  /// Returns the raw map rather than a model on purpose: these four values are
  /// shown, counted down and dropped, and a named class for them would be a
  /// class whose instances must never be stored. The screen holds them in local
  /// state and a timer clears it.
  Future<Map<String, dynamic>> reveal(String id) async =>
      await _api.post('/cards/$id/reveal', body: {});

  Future<Card> freeze(String id, bool frozen) async => Card.fromJson(
        await _api.post('/cards/$id/${frozen ? 'freeze' : 'unfreeze'}', body: {}),
      );

  Future<CardControls> setControls(String id, Map<String, Object?> patch) async =>
      CardControls.fromJson(await _api.put('/cards/$id/controls', body: patch));

  /// Replaces the card's limits with exactly this list.
  ///
  /// A PUT, and the server treats it as a replacement — so omitting a window
  /// removes its cap rather than leaving it alone. The controls screen sends
  /// both windows every time for that reason.
  Future<List<CardLimit>> setLimits(String id, List<Map<String, Object?>> limits) async {
    final r = await _api.put('/cards/$id/limits', body: {'limits': limits});
    return ((r['data'] as List?) ?? (r['limits'] as List?) ?? [])
        .map((e) => CardLimit.fromJson(Map<String, dynamic>.from(e as Map)))
        .toList();
  }

  Future<void> setPin(String id, String pin) => _api.post('/cards/$id/pin', body: {'pin': pin});

  // --- Plastic (screen 38) ----------------------------------------------------

  Future<PhysicalOrder> order({
    required String cardId,
    required String recipientName,
    required String line1,
    String? line2,
    required String city,
    required String postcode,
    required String country,
    required String idempotencyKey,
  }) async =>
      PhysicalOrder.fromJson(await _api.post(
        '/cards/$cardId/order',
        body: {
          'recipientName': recipientName,
          'line1': line1,
          if (line2 != null && line2.isNotEmpty) 'line2': line2,
          'city': city,
          'postcode': postcode,
          'country': country,
        },
        headers: {'idempotency-key': idempotencyKey},
      ));

  /// The live order, or null. Null is the ordinary answer for a virtual card.
  Future<PhysicalOrder?> orderStatus(String cardId) async {
    final r = await _api.get('/cards/$cardId/order');
    final data = r['data'];
    if (data == null) return null;
    return PhysicalOrder.fromJson(Map<String, dynamic>.from(data as Map));
  }

  // --- The simulated network (screens 36, 39) ---------------------------------

  /// The sandbox merchants.
  ///
  /// `/cards/merchants`, not `/card-network/merchants`. The first version of
  /// this method reasoned from the name — the merchants belong to the network
  /// simulator, so surely they hang off `/card-network` — and got a 404 on every
  /// call, which the create screen would have shown as an empty merchant-lock
  /// picker with no error anywhere.
  ///
  /// `CardsController` declares `@Get('merchants')`, so the route is under
  /// `/cards`. Found by `verify-mobile-screens.mjs` walking the paths this file
  /// actually calls, which is the entire argument for that gate: a path invented
  /// from a plausible mental model type-checks perfectly.
  Future<List<SimMerchant>> merchants() async =>
      _rows(await _api.get('/cards/merchants'), SimMerchant.fromJson);

  /// Originates a purchase.
  ///
  /// In a real system a merchant does this and the cardholder never touches it.
  /// Here the cardholder is also the merchant, because M06 has not built the
  /// merchant application yet — so the demo purchase on the card detail screen
  /// calls it directly with the card's own network token.
  ///
  /// `idempotencyKey` is required since P5.10: the server refuses a network
  /// request without one, because a retried authorization used to place a
  /// second hold. Minted by the caller, per the contract at the top of this
  /// class.
  Future<AuthorizationResult> authorize({
    required String token,
    required String merchantId,
    required String amount,
    required String asset,
    required String channel,
    required String idempotencyKey,
  }) async =>
      AuthorizationResult.fromJson(await _api.post(
        '/card-network/authorize',
        body: {
          'token': token,
          'merchantId': merchantId,
          'amount': amount,
          'asset': asset,
          'channel': channel,
        },
        headers: {'idempotency-key': idempotencyKey},
      ));

  Future<void> verifyThreeDs(String challengeId, String code) =>
      _api.post('/3ds/verify', body: {'challengeId': challengeId, 'code': code});

  /// "That was not me." Needs no code and declines the purchase (P5.11).
  Future<void> denyThreeDs(String challengeId) =>
      _api.post('/3ds/verify', body: {'challengeId': challengeId, 'decision': 'deny'});

  /// A fresh code for a purchase that is waiting on one; the old code stops
  /// working. What a push-opened challenge calls, because the push carries no
  /// code by design (P5.11).
  Future<AuthorizationResult> reissueChallenge(String authorizationId) async =>
      AuthorizationResult.fromJson(
        await _api.post('/3ds/challenge', body: {'authorizationId': authorizationId}),
      );

  // --- Transaction detail (P5.11) ---------------------------------------------

  Future<CardTransactionDetail> transaction(String cardId, String authorizationId) async =>
      CardTransactionDetail.fromJson(
        await _api.get('/cards/$cardId/transactions/$authorizationId'),
      );

  /// The merchant's side of a purchase, from the transaction screen. Sandbox
  /// affordances until M06 gives merchants an app; each takes a key minted by
  /// the caller, per the contract at the top of this class.
  Future<void> capture(String authorizationId, {required String idempotencyKey}) => _api.post(
        '/card-network/capture',
        body: {'authorizationId': authorizationId},
        headers: {'idempotency-key': idempotencyKey},
      );

  Future<void> voidAuthorization(String authorizationId, {required String idempotencyKey}) =>
      _api.post(
        '/card-network/void',
        body: {'authorizationId': authorizationId},
        headers: {'idempotency-key': idempotencyKey},
      );

  Future<void> refund(String captureId, {required String reason, required String idempotencyKey}) =>
      _api.post(
        '/card-network/refund',
        body: {'captureId': captureId, 'reason': reason},
        headers: {'idempotency-key': idempotencyKey},
      );

  Future<void> chargeback(
    String captureId, {
    required String reasonCode,
    required String reason,
    required String idempotencyKey,
  }) =>
      _api.post(
        '/card-network/chargeback',
        body: {'captureId': captureId, 'reasonCode': reasonCode, 'reason': reason},
        headers: {'idempotency-key': idempotencyKey},
      );

  // --- Apple Pay / Google Pay, mocked at the adapter (P5.11) ------------------

  /// Adds the card to a phone wallet. Step-up gated on the server.
  Future<WalletToken> provisionWallet(String cardId, {required String wallet, required String deviceName}) async =>
      WalletToken.fromJson(await _api.post(
        '/cards/$cardId/wallet-tokens',
        body: {'wallet': wallet, 'deviceName': deviceName},
      ));

  Future<void> removeWallet(String cardId, String tokenId) =>
      _api.del('/cards/$cardId/wallet-tokens/$tokenId');

  /// Sandbox: pay with the phone. The token reference never leaves the server.
  Future<AuthorizationResult> tap(
    String cardId,
    String tokenId, {
    required String merchantId,
    required String amount,
    required String idempotencyKey,
  }) async =>
      AuthorizationResult.fromJson(await _api.post(
        '/cards/$cardId/wallet-tokens/$tokenId/tap',
        body: {'merchantId': merchantId, 'amount': amount},
        headers: {'idempotency-key': idempotencyKey},
      ));
}

/// A freshly issued card: everything `Card` has, plus the secrets shown once.
///
/// Hand-written rather than generated, and the reason is worth stating: the
/// service's create method returns `CardView & { pan; cvv }`, an intersection
/// with an anonymous type. The generator reads declared interfaces and refuses
/// anything else rather than guessing — which is correct — so this composes the
/// generated `Card` instead of restating its seventeen fields.
///
/// Composition, not copying: if `CardView` gains a field, `card` gains it too
/// and nothing here has to change.
class IssuedCard {
  const IssuedCard({required this.card, required this.pan, required this.cvv});

  final Card card;
  final String pan;
  final String cvv;

  factory IssuedCard.fromJson(Map<String, dynamic> j) => IssuedCard(
        card: Card.fromJson(j),
        pan: j['pan'] as String,
        cvv: j['cvv'] as String,
      );
}

final cardsRepoProvider = Provider<CardsRepo>((ref) => CardsRepo(ref.read(apiClientProvider)));

/// The card list. Watched by the list screen and invalidated by every mutation.
final cardsProvider = FutureProvider<List<Card>>(
  (ref) => ref.read(cardsRepoProvider).cards(),
);

/// One card with its controls, limits, usage, transactions and delivery.
///
/// `family` rather than one provider holding the selected id: two card detail
/// screens in the navigation stack are reachable (list → card → 3DS → back to a
/// different card), and a single provider would have them fighting over it.
final cardDetailProvider = FutureProvider.family<CardDetail, String>(
  (ref, id) => ref.read(cardsRepoProvider).detail(id),
);

/// The sandbox merchants, for the lock picker and the demo purchase.
///
/// `keepAlive` because this is a fixture list that does not change within a
/// session, and refetching it every time the create screen opens is a round trip
/// for an answer nobody expects to differ.
final simMerchantsProvider = FutureProvider<List<SimMerchant>>((ref) {
  ref.keepAlive();
  return ref.read(cardsRepoProvider).merchants();
});

/// One purchase with its captures and timeline (P5.11). Keyed by card and
/// authorization, because the server checks the pair.
final cardTransactionProvider =
    FutureProvider.family<CardTransactionDetail, ({String cardId, String authorizationId})>(
  (ref, k) => ref.read(cardsRepoProvider).transaction(k.cardId, k.authorizationId),
);
