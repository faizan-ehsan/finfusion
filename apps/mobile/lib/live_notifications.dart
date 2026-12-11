import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:socket_io_client/socket_io_client.dart' as io;

import 'core/api_client.dart';
import 'core/cards_repo.dart';
import 'core/i18n/i18n.dart';
import 'core/pay_links.dart';
import 'core/providers.dart';
import 'features/notifications/notifications_screen.dart' show notificationsProvider;
import 'router.dart';

/// Where in-app notifications are shown from outside any one screen.
final rootMessengerKey = GlobalKey<ScaffoldMessengerState>();

/// Live notifications on the phone (P5.11).
///
/// The mobile screens doc says the 3-D Secure screen is "push-triggered", and
/// M05 §4 asks for a push on every card event. The service side has done that
/// since P5.7 — every card event reaches the notification service, which emits
/// on `/ws/notifications` — but nothing on the phone was listening. A purchase
/// made on the web whose challenge had to be answered on the phone simply
/// could not be.
///
/// This is the in-app half: one socket for the signed-in app. Each event
/// refreshes the card screens it concerns (the socket decides *when*; the GETs
/// stay the truth) and shows a snackbar whose action opens what it is about —
/// for a challenge, the challenge screen, built from the event's own data. The
/// event never carries the code; the challenge screen asks for one.
///
/// OS-level push (FCM/APNs) is the other half and needs platform credentials
/// the sandbox does not have; `docs/known-gaps.md` records it.
class LiveNotifications {
  LiveNotifications(this._ref);
  final Ref _ref;
  io.Socket? _socket;

  void connect() {
    final api = _ref.read(apiClientProvider);
    final token = api.accessToken;
    if (token == null || _socket != null) return;

    final socket = io.io(
      ApiClient.origin,
      io.OptionBuilder()
          .setPath('/ws/notifications')
          .setTransports(['websocket'])
          .setAuth({'token': token})
          .disableAutoConnect()
          .enableReconnection()
          .build(),
    );
    // Access tokens are short-lived; a reconnect must present the current one,
    // not the one the socket was born with.
    socket.io.on('reconnect_attempt', (_) {
      final current = api.accessToken;
      if (current != null) socket.auth = {'token': current};
    });
    socket.on('notification', _onNotification);
    socket.connect();
    _socket = socket;
  }

  void disconnect() {
    _socket?.dispose();
    _socket = null;
  }

  void _onNotification(dynamic raw) {
    if (raw is! Map) return;
    final event = Map<String, dynamic>.from(raw);
    final key = event['templateKey'] as String? ?? '';
    final data = event['data'] is Map ? Map<String, dynamic>.from(event['data'] as Map) : <String, dynamic>{};

    // An open inbox shows the new row at once; a closed one refetches on open.
    _ref.invalidate(notificationsProvider);

    if (key.startsWith('card.')) {
      _ref.invalidate(cardsProvider);
      final cardId = data['cardId'];
      if (cardId is String) _ref.invalidate(cardDetailProvider(cardId));
    }

    final t = _ref.read(tProvider);
    final route = routeForNotification(key, data);
    rootMessengerKey.currentState
      ?..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(
        duration: Duration(seconds: key == 'card.3ds_challenge' ? 20 : 6),
        content: Text('${event['title'] ?? ''}\n${event['body'] ?? ''}'.trim()),
        action: route == null
            ? null
            : SnackBarAction(
                label: key == 'card.3ds_challenge' ? t('notify.review') : t('notify.open'),
                onPressed: () => _ref.read(routerProvider).go(route),
              ),
      ));
  }
}

final liveNotificationsProvider = Provider<LiveNotifications>((ref) {
  final live = LiveNotifications(ref);
  ref.onDispose(live.disconnect);
  return live;
});

/// Where a notification leads, from its data. Pure, for test.
///
/// A challenge opens the challenge screen with everything it needs to show
/// what is being approved and to ask for a code; a purchase event opens that
/// purchase; anything else about a card opens the card.
String? routeForNotification(String templateKey, Map<String, dynamic> data) {
  String? s(String k) => data[k] is String ? data[k] as String : null;

  if (s('challengeId') != null && s('authorizationId') != null) {
    return Uri(path: '/cards/3ds', queryParameters: {
      'challengeId': s('challengeId')!,
      'authorizationId': s('authorizationId')!,
      if (s('cardId') != null) 'cardId': s('cardId')!,
      if (s('merchantName') != null) 'merchant': s('merchantName')!,
      if (s('amount') != null) 'amount': s('amount')!,
      if (s('asset') != null) 'asset': s('asset')!,
      if (s('expiresAt') != null) 'expiresAt': s('expiresAt')!,
    }).toString();
  }
  if (s('cardId') != null && s('authorizationId') != null) {
    return '/cards/${s('cardId')}/transactions/${s('authorizationId')}';
  }
  if (s('cardId') != null) return '/cards/${s('cardId')}';

  // M06 (P6.11): a business's notice to its customer opens what it is about —
  // the same rules as the web inbox (`apps/web/src/lib/notification-links.ts`).
  // Each template is named, because the business's team gets its own template
  // for the same event, and an id is used only when it is one.
  final disputeId = _id(s('disputeId'));
  if (_customerDisputeTemplates.contains(templateKey) && disputeId != null) return '/disputes/$disputeId';
  if (_customerSubscriptionTemplates.contains(templateKey)) return _ownPath(s('manageUrl')) ?? '/subscriptions';
  if (templateKey == 'merchant.invoice_sent' || templateKey == 'merchant.invoice_reminder') return _ownPath(s('invoiceUrl'));
  if (templateKey == 'merchant.charged_you') return '/saved-businesses';
  final paymentId = _id(s('paymentId'));
  if (templateKey == 'merchant.refund_received') return s('method') == 'wallet' && paymentId != null ? '/activity/$paymentId' : '/activity';
  return null;
}

const _customerDisputeTemplates = {
  'merchant.dispute_business_replied',
  'merchant.dispute_submitted_customer',
  'merchant.dispute_refunded_customer',
  'merchant.dispute_declined_customer',
};

const _customerSubscriptionTemplates = {
  'merchant.subscription_charged',
  'merchant.subscription_payment_failed',
  'merchant.subscription_ended_unpaid',
  'merchant.subscription_trial_ending',
};

final _uuidPattern = RegExp(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', caseSensitive: false);

String? _id(String? v) => v != null && _uuidPattern.hasMatch(v) ? v : null;

/// The in-app path of a link the merchant service built — by its shape only, never its host.
String? _ownPath(String? url) {
  if (url == null) return null;
  final route = payLinkRoute(url);
  return route != null && (route.startsWith('/invoice/') || route.startsWith('/subscribe/')) ? route : null;
}
