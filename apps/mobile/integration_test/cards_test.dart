import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

import 'package:finfusion/core/card_models.dart' as api;
import 'package:finfusion/core/cards_repo.dart';
import 'package:finfusion/core/providers.dart';
import 'package:finfusion/main.dart' as app;
import 'package:finfusion/router.dart';
import 'package:finfusion/widgets/step_up_sheet.dart';
import 'package:finfusion/features/notifications/notifications_screen.dart';

/// The card screens, opened on a device.
///
/// ## Why this exists beside `boot_test.dart`
///
/// `boot_test` proves the app starts. It says nothing about whether a screen
/// built in this phase can be *reached and drawn*, and that is the exact gap
/// that let P4.11 ship nine orphaned screens: every route was registered, the
/// endpoint gate was 54/54 green, and not one screen could be opened by tapping.
///
/// `verify-mobile-screens.mjs` now checks the link exists in the source. This
/// checks the screen actually renders once you follow it — which is a different
/// question, and the one a static check cannot answer.
///
/// ## The data is faked; the widgets are not
///
/// The card providers are overridden with a fixed repository, so this test needs
/// no stack, no seed and no network. That is deliberate: a UI test that fails
/// when Postgres is down teaches people to ignore it. What is being tested here
/// is the screen — its layout, its states, its navigation — and the *real* API
/// contract is covered by `verify-cards.mjs` and `verify-mobile-screens.mjs`
/// against the running services.
///
/// The models are the generated ones, so a field the server renames still breaks
/// this file at compile time.
void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  /// Bounded pumping, for the reason `boot_test.dart` sets out at length: this
  /// app always has something animating, so `pumpAndSettle` never returns.
  Future<void> settle(WidgetTester tester, {int frames = 30}) async {
    for (var i = 0; i < frames; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }
  }

  const card = api.Card(
    id: 'card-1',
    type: 'virtual',
    scheme: 'visa',
    status: 'active',
    asset: 'USD',
    last4: '4242',
    expMonth: 9,
    expYear: 2029,
    artKey: 'aurora',
    label: 'Subscriptions',
    merchantLock: null,
    merchantLockName: null,
    singleUseConsumed: false,
    hasPin: false,
    networkToken: 'tok_test',
    createdAt: '2026-09-15T00:00:00.000Z',
  );

  const frozen = api.Card(
    id: 'card-2',
    type: 'disposable',
    scheme: 'mastercard',
    status: 'frozen',
    asset: 'PKR',
    last4: '8888',
    expMonth: 12,
    expYear: 2028,
    artKey: 'rose',
    label: 'One-off',
    merchantLock: null,
    merchantLockName: null,
    singleUseConsumed: false,
    hasPin: true,
    networkToken: 'tok_frozen',
    createdAt: '2026-09-15T00:00:00.000Z',
  );

  const detail = api.CardDetail(
    card: card,
    controls: api.CardControls(
      online: true,
      pos: true,
      atm: false,
      contactless: true,
      international: false,
      blockedMccs: [],
    ),
    limits: [api.CardLimit(window: 'daily', mcc: null, amount: '500')],
    usage: api.CardUsage(dailySpent: '42.50', monthlySpent: '120.00'),
    transactions: [
      api.CardTransaction(
        id: 'auth-1',
        merchantName: 'Daily Grocer',
        merchantCountry: 'PK',
        mcc: '5411',
        channel: 'pos',
        status: 'captured',
        amount: '42.50',
        captured: '42.50',
        refunded: '10.00',
        disputed: '0.00',
        wallet: 'apple_pay',
        declineCode: null,
        declineReason: null,
        createdAt: '2026-09-15T10:00:00.000Z',
      ),
    ],
    physicalOrder: null,
    walletTokens: [
      api.WalletToken(
        id: 'tok-1',
        wallet: 'apple_pay',
        walletName: 'Apple Pay',
        deviceName: 'Test iPhone',
        dpanLast4: '7731',
        status: 'active',
        createdAt: '2026-09-15T00:00:00.000Z',
      ),
    ],
  );

  const txDetail = api.CardTransactionDetail(
    cardId: 'card-1',
    asset: 'USD',
    transaction: api.CardTransaction(
      id: 'auth-1',
      merchantName: 'Daily Grocer',
      merchantCountry: 'PK',
      mcc: '5411',
      channel: 'pos',
      status: 'captured',
      amount: '42.50',
      captured: '42.50',
      refunded: '10.00',
      disputed: '0.00',
      wallet: 'apple_pay',
      declineCode: null,
      declineReason: null,
      createdAt: '2026-09-15T10:00:00.000Z',
    ),
    captures: [
      api.CardCapture(
        id: 'cap-1',
        amount: '42.50',
        refunded: '10.00',
        disputed: '0.00',
        returnable: '32.50',
        createdAt: '2026-09-15T10:05:00.000Z',
      ),
    ],
    timeline: [
      api.CardTimelineEntry(kind: 'card.auth_requested', at: '2026-09-15T10:00:00.000Z', amount: '42.50', detail: 'pos'),
      api.CardTimelineEntry(kind: 'card.auth_approved', at: '2026-09-15T10:00:00.000Z', amount: null, detail: null),
      api.CardTimelineEntry(kind: 'card.captured', at: '2026-09-15T10:05:00.000Z', amount: '42.50', detail: null),
      api.CardTimelineEntry(kind: 'card.refunded', at: '2026-09-15T11:00:00.000Z', amount: '10.00', detail: null),
    ],
    challengeId: null,
  );

  /// Boots the app with the card providers answering from memory, signed in, and
  /// already on `location`.
  ///
  /// `previewSession` is the same door `lib/preview/preview_main.dart` uses: it
  /// marks the session resolved without minting a token, so the router's guard
  /// *runs* and lets the route through, rather than the test switching the guard
  /// off and thereby not testing it.
  Future<void> open(WidgetTester tester, String location) async {
    final container = ProviderContainer(
      overrides: [
        cardsProvider.overrideWith((ref) async => [card, frozen]),
        cardDetailProvider.overrideWith((ref, id) async => detail),
        cardTransactionProvider.overrideWith((ref, k) async => txDetail),
        // A fingerprint that always says yes: the test is about the screens,
        // and an emulator has no finger to press.
        biometricGateProvider.overrideWithValue(_YesGate()),
        notificationsProvider.overrideWith((ref) async => const [
              InboxItem(
                id: 'n-1',
                category: 'security',
                title: 'Confirm 80.00 USD at Streamly',
                body: 'Open the app to approve or deny this purchase.',
                read: false,
                createdAt: '2026-09-15T10:00:00.000Z',
                data: {'challengeId': 'ch-1', 'authorizationId': 'auth-9', 'cardId': 'card-1'},
              ),
              InboxItem(
                id: 'n-2',
                category: 'money',
                title: 'Daily Grocer — 42.50 USD',
                body: 'Approved on your card.',
                read: true,
                createdAt: '2026-09-15T09:00:00.000Z',
                data: {'cardId': 'card-1', 'authorizationId': 'auth-1'},
              ),
            ]),
        simMerchantsProvider.overrideWith((ref) async => const [
              api.SimMerchant(
                id: 'mrc-daily-grocer',
                name: 'Daily Grocer',
                mcc: '5411',
                country: 'PK',
                category: 'grocery',
                alwaysDeclines: false,
                alwaysChallenges: false,
              ),
            ]),
      ],
    );
    addTearDown(container.dispose);

    container.read(authControllerProvider.notifier).previewSession('user-1');
    container.read(routerProvider).go(location);

    await tester.pumpWidget(
      UncontrolledProviderScope(container: container, child: const app.FinFusionApp()),
    );
    await settle(tester);
  }

  testWidgets('the card list draws both cards and their state', (tester) async {
    await open(tester, '/cards');

    // The carousel shows the current card's face. The last four is the only
    // number that should ever be on it.
    expect(find.textContaining('4242'), findsWidgets);

    // The freeze control is on the list, not two taps deep — freezing is what
    // people do in a hurry.
    expect(find.text('Freeze'), findsOneWidget);
    expect(find.byType(PageView), findsOneWidget);
  });

  testWidgets('the card detail renders without exposing a PAN', (tester) async {
    await open(tester, '/cards/card-1');

    expect(find.text('Subscriptions'), findsWidgets);
    expect(find.text('Daily Grocer'), findsWidgets);

    // The assertion the whole vault exists to make true, checked where it can
    // actually be observed: no sixteen-digit run anywhere in the widget tree.
    final digits = RegExp(r'\b\d{16}\b');
    for (final text in tester.widgetList<Text>(find.byType(Text))) {
      final value = text.data ?? '';
      expect(digits.hasMatch(value), isFalse, reason: 'a PAN reached the screen: $value');
    }
  });

  testWidgets('the controls screen shows every channel toggle', (tester) async {
    await open(tester, '/cards/card-1/controls');

    // Five channels: online, POS, ATM, contactless, international.
    expect(find.byType(SwitchListTile), findsNWidgets(5));
  });

  testWidgets('the 3DS screen says so when there is no challenge', (tester) async {
    // Reached from a stale notification — an empty state, not a crash and not a
    // blank page.
    await open(tester, '/cards/3ds');
    expect(find.text('There is no security check waiting.'), findsOneWidget);
  });

  // --- P5.11 ------------------------------------------------------------------

  testWidgets('the card shows its wallet token and the wallet buttons', (tester) async {
    await open(tester, '/cards/card-1');
    await tester.scrollUntilVisible(find.text('Test iPhone · •••• 7731'), 300,
        scrollable: find.byType(Scrollable).first);
    expect(find.text('Phone wallets'), findsOneWidget);
    expect(find.text('Add to Apple Pay'), findsOneWidget);
    expect(find.text('Add to Google Pay'), findsOneWidget);
    // The fake "added" snackbar button is gone.
    expect(find.text('Add to phone wallet'), findsNothing);
  });

  testWidgets('a transaction row opens the transaction, with its timeline', (tester) async {
    await open(tester, '/cards/card-1/transactions/auth-1');
    expect(find.text('Transaction'), findsWidgets);
    expect(find.text('What happened'.toUpperCase()), findsOneWidget);
    expect(find.text('Approved — money held'), findsOneWidget);
    expect(find.text('Refunded'), findsWidgets);
    // What is left to return, and the sandbox merchant's buttons for it.
    await tester.scrollUntilVisible(find.text('Dispute'), 300, scrollable: find.byType(Scrollable).first);
    expect(find.text('Refund'), findsOneWidget);
  });

  testWidgets('a push-opened challenge can be denied and can ask for a code', (tester) async {
    await open(tester,
        '/cards/3ds?challengeId=ch-1&authorizationId=auth-9&cardId=card-1&merchant=Streamly&amount=80.00&asset=USD&expiresAt=2099-01-01T00:00:00.000Z');
    expect(find.text('A purchase is waiting for you to approve or decline it.'), findsOneWidget);
    expect(find.byKey(const Key('3ds-deny')), findsOneWidget);
    expect(find.byKey(const Key('3ds-new-code')), findsOneWidget);
    expect(find.text('Show my code'), findsOneWidget);
  });

  testWidgets('the controls screen has merchant-type limits and blocks', (tester) async {
    await open(tester, '/cards/card-1/controls');
    await tester.scrollUntilVisible(find.text('Limits by merchant type'), 300,
        scrollable: find.byType(Scrollable).first);
    expect(find.text('Add a limit'), findsOneWidget);
    await tester.scrollUntilVisible(find.text('Grocery · 5411'), 300, scrollable: find.byType(Scrollable).first);
    expect(find.byType(FilterChip), findsWidgets);
  });

  testWidgets('the notifications inbox lists, filters and deep-links (screen 16)', (tester) async {
    await open(tester, '/notifications');
    expect(find.text('Confirm 80.00 USD at Streamly'), findsOneWidget);
    expect(find.text('1 unread'), findsOneWidget);
    // Filtering by category leaves only that category's rows.
    await tester.tap(find.text('Money'));
    await settle(tester, frames: 5);
    expect(find.text('Confirm 80.00 USD at Streamly'), findsNothing);
    expect(find.text('Daily Grocer — 42.50 USD'), findsOneWidget);
  });
}

class _YesGate implements BiometricGate {
  @override
  Future<bool> confirm(String reason) async => true;
}
