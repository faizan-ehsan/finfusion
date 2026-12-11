import 'package:flutter_test/flutter_test.dart';

import 'package:finfusion/live_notifications.dart';

/// Where a live notification leads (P5.11).
///
/// The socket itself needs a running gateway; *where it sends you* is a pure
/// function of the event's data, and that is the part a wrong answer would
/// hurt: a challenge push that opened the card instead of the challenge would
/// leave a purchase one correct guess from approval until it expired.
void main() {
  test('a challenge opens the challenge screen, with what it needs and no code', () {
    final route = routeForNotification('card.3ds_challenge', {
      'challengeId': 'ch-1',
      'authorizationId': 'auth-1',
      'cardId': 'card-1',
      'merchantName': 'Streamly',
      'amount': '80.00',
      'asset': 'USD',
      'expiresAt': '2026-09-28T10:05:00.000Z',
    })!;
    final uri = Uri.parse(route);
    expect(uri.path, '/cards/3ds');
    expect(uri.queryParameters['challengeId'], 'ch-1');
    // The authorization is what "show my code" reissues against.
    expect(uri.queryParameters['authorizationId'], 'auth-1');
    expect(uri.queryParameters['merchant'], 'Streamly');
    expect(uri.queryParameters.containsKey('demo'), isFalse);
  });

  test('a purchase event opens that purchase', () {
    expect(
      routeForNotification('card.authorized', {'cardId': 'card-1', 'authorizationId': 'auth-1'}),
      '/cards/card-1/transactions/auth-1',
    );
  });

  test('any other card event opens the card', () {
    expect(routeForNotification('card.wallet_added', {'cardId': 'card-1'}), '/cards/card-1');
  });

  test('an event about nothing on a card goes nowhere', () {
    expect(routeForNotification('pay.p2p.received', {'amount': '5.00'}), isNull);
  });
}
