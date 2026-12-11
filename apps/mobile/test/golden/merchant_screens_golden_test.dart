import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:finfusion/core/locale_provider.dart';
import 'package:finfusion/core/merchant_models.dart';
import 'package:finfusion/core/merchant_repo.dart';
import 'package:finfusion/core/providers.dart';
import 'package:finfusion/features/business/dispute_screen.dart';
import 'package:finfusion/features/business/disputes_screen.dart';
import 'package:finfusion/features/business/saved_businesses_screen.dart';
import 'package:finfusion/features/business/subscriptions_screen.dart';
import 'package:finfusion/theme/app_theme.dart';

/// Golden tests for the customer's side of the merchant suite (P6.11; doc 14
/// §5 clause 2, "Flutter goldens"), added by the Phase 6 audit — until then the
/// only goldens in the app were the wallets screen's.
///
/// Four screens, each pinned four ways: light, dark, Urdu (right to left, with
/// the real Urdu strings rather than a bare `Directionality`), and 320 px wide,
/// where an overflow raises during the pump and fails the test before the image
/// is even compared. The data is the generated models, so a renamed field
/// breaks this file at compile time, not at run time.
///
/// Regenerate deliberately with:
///   flutter test --update-goldens test/golden
void main() {
  const id = '7f9c2b1e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';
  const shop = BusinessRef(id: id, name: 'Chai & Co');

  const payment = BusinessPayment(
    id: id,
    merchant: shop,
    method: 'wallet',
    asset: 'USD',
    amount: '50.00',
    refunded: '0.00',
    disputed: '0.00',
    description: 'Desk lamp',
    paidAt: '2026-10-18T10:00:00.000Z',
    card: null,
    dispute: null,
    disputable: '50.00',
    disputeWindowEndsAt: '2099-01-01T00:00:00.000Z',
  );

  const dispute = CustomerDisputeDetail(
    id: id,
    mode: 'live',
    paymentId: id,
    source: 'customer',
    reasonCode: 'not_received',
    reason: 'The lamp never arrived.',
    state: 'evidence',
    active: true,
    method: 'wallet',
    asset: 'USD',
    amount: '50.00',
    evidenceDueAt: '2099-01-01T00:00:00.000Z',
    createdAt: '2026-10-18T10:00:00.000Z',
    merchant: shop,
    repaid: '0.00',
    payment: DisputedPayment(id: id, amount: '50.00', method: 'wallet', description: 'Desk lamp', paidAt: '2026-10-18T10:00:00.000Z'),
    thread: [
      DisputeItem(id: 'i-1', party: 'customer', kind: 'state', state: DisputeStateChange(from: null, to: 'open'), createdAt: '2026-10-18T10:00:00.000Z'),
      DisputeItem(id: 'i-2', party: 'customer', kind: 'message', body: 'The lamp never arrived.', createdAt: '2026-10-18T10:00:00.000Z'),
      DisputeItem(
        id: 'i-3',
        party: 'merchant',
        kind: 'file',
        body: 'Courier note',
        file: DisputeFile(name: 'courier-note.pdf', contentType: 'application/pdf', size: 2048),
        createdAt: '2026-10-18T11:00:00.000Z',
      ),
    ],
    actions: ['respond', 'upload', 'withdraw'],
  );

  const sub = MySubscription(
    id: id,
    status: 'active',
    plan: MyPlan(id: id, name: 'Daily brew', interval: 'month', intervalCount: 1, amount: '9.00'),
    quantity: 1,
    asset: 'USD',
    amount: '9.00',
    currentPeriodEnd: '2099-01-01T00:00:00.000Z',
    cancelAtPeriodEnd: false,
    upcoming: UpcomingCharge(at: '2099-01-01T00:00:00.000Z', amount: '9.00', retry: false),
    url: 'http://localhost:3000/subscribe/Tok3nTok3n',
    createdAt: '2026-10-01T00:00:00.000Z',
    merchant: shop,
  );

  const pastDue = MySubscription(
    id: '8a9c2b1e-1d2a-4c3b-9e8f-0a1b2c3d4e5f',
    status: 'past_due',
    plan: MyPlan(id: id, name: 'Weekly beans', interval: 'week', intervalCount: 1, amount: '4.50'),
    quantity: 2,
    asset: 'USD',
    amount: '9.00',
    currentPeriodEnd: '2099-01-01T00:00:00.000Z',
    cancelAtPeriodEnd: true,
    upcoming: UpcomingCharge(at: '2099-01-01T00:00:00.000Z', amount: '9.00', retry: true),
    url: 'http://localhost:3000/subscribe/Tok3nTok3m',
    createdAt: '2026-09-01T00:00:00.000Z',
    merchant: BusinessRef(id: id, name: 'Roastery'),
  );

  List<Override> overrides() => [
        merchantRepoProvider.overrideWith((ref) => _FakeMerchant(ref.read(apiClientProvider), payment, dispute)),
        myDisputeProvider.overrideWith((ref, _) async => dispute),
        mySubscriptionsProvider.overrideWith((ref) async => [sub, pastDue]),
        mandatesProvider.overrideWith((ref) async => const [
              SavedWithBusiness(id: id, method: 'wallet', status: 'active', createdAt: '2026-10-01T00:00:00.000Z', merchant: shop),
              SavedWithBusiness(
                id: '9b9c2b1e-1d2a-4c3b-9e8f-0a1b2c3d4e5f',
                method: 'card',
                status: 'active',
                createdAt: '2026-09-01T00:00:00.000Z',
                merchant: BusinessRef(id: id, name: 'Roastery'),
              ),
            ]),
      ];

  /// Settles a screen whose background animates forever (see the wallets
  /// goldens: `pumpAndSettle` would time out; fixed frames do not).
  Future<void> settle(WidgetTester tester) async {
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    await tester.pump(const Duration(milliseconds: 400));
  }

  /// Pumps [screen] inside the real theme, in [locale], the way the app does:
  /// an explicit `Directionality` from the locale, motion disabled.
  Future<void> pumpScreen(
    WidgetTester tester,
    Widget screen, {
    ThemeMode mode = ThemeMode.light,
    String locale = 'en',
    Size size = const Size(390, 844),
  }) async {
    final container = ProviderContainer(overrides: overrides());
    addTearDown(container.dispose);
    if (locale != 'en') await container.read(localeProvider.notifier).set(Locale(locale));
    await tester.pumpWidget(
      UncontrolledProviderScope(
        container: container,
        child: MaterialApp(
          debugShowCheckedModeBanner: false,
          theme: buildLightTheme(),
          darkTheme: buildDarkTheme(),
          themeMode: mode,
          home: MediaQuery(
            data: MediaQueryData(size: size, disableAnimations: true),
            child: Directionality(
              textDirection: locale == 'ur' ? TextDirection.rtl : TextDirection.ltr,
              child: screen,
            ),
          ),
        ),
      ),
    );
    await settle(tester);
  }

  final screens = <String, Widget>{
    'disputes': const DisputesScreen(),
    'dispute': const DisputeScreen(id: id),
    'subscriptions': const SubscriptionsScreen(),
    'saved_businesses': const SavedBusinessesScreen(),
  };

  for (final MapEntry(key: name, value: screen) in screens.entries) {
    group(name, () {
      for (final MapEntry(key: theme, value: mode) in {'light': ThemeMode.light, 'dark': ThemeMode.dark}.entries) {
        testWidgets('renders in $theme', (tester) async {
          await pumpScreen(tester, screen, mode: mode);
          expect(tester.takeException(), isNull);
          await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/${name}_$theme.png'));
        });
      }

      testWidgets('mirrors in Urdu', (tester) async {
        await pumpScreen(tester, screen, locale: 'ur');
        expect(tester.takeException(), isNull);
        expect(Directionality.of(tester.element(find.byType(Scaffold).first)), TextDirection.rtl);
        await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/${name}_ur.png'));
      });

      testWidgets('does not overflow at 320 px', (tester) async {
        await pumpScreen(tester, screen, size: const Size(320, 640));
        // A RenderFlex overflow raises during the pump; none may have.
        expect(tester.takeException(), isNull);
        await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/${name}_320.png'));
      });
    });
  }
}

class _FakeMerchant extends MerchantRepo {
  _FakeMerchant(super.api, this.payment, this.dispute);
  final BusinessPayment payment;
  final CustomerDisputeDetail dispute;

  @override
  Future<({List<CustomerDispute> rows, String? next})> myDisputes({String? cursor}) async => (
        rows: [
          CustomerDispute(
            id: dispute.id,
            mode: dispute.mode,
            paymentId: dispute.paymentId,
            source: dispute.source,
            reasonCode: dispute.reasonCode,
            reason: dispute.reason,
            state: dispute.state,
            active: dispute.active,
            method: dispute.method,
            asset: dispute.asset,
            amount: dispute.amount,
            evidenceDueAt: dispute.evidenceDueAt,
            createdAt: dispute.createdAt,
            merchant: dispute.merchant,
            repaid: dispute.repaid,
          ),
        ],
        next: null,
      );

  @override
  Future<({List<BusinessPayment> rows, String? next})> myPayments({String? cursor}) async => (rows: [payment], next: null);
}
