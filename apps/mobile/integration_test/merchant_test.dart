import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

import 'package:finfusion/core/card_models.dart' as cards;
import 'package:finfusion/core/cards_repo.dart';
import 'package:finfusion/core/locale_provider.dart';
import 'package:finfusion/core/merchant_models.dart';
import 'package:finfusion/core/merchant_repo.dart';
import 'package:finfusion/core/payments_models.dart';
import 'package:finfusion/core/payments_repo.dart';
import 'package:finfusion/core/providers.dart';
import 'package:finfusion/main.dart' as app;
import 'package:finfusion/router.dart';

/// The customer's side of the merchant suite on a device (P6.11): activity and
/// the transaction detail (mobile screens 13 and 14), disputes and one dispute,
/// subscriptions and one subscription, saved methods, and paying a business — a
/// checkout, a payment link, an invoice, a subscription offer — in English and
/// in Urdu.
///
/// The data is faked and the widgets are not, for the reason `cards_test.dart`
/// gives: this is about the screens drawing and being reachable; the API
/// contract is `verify-merchant.mjs`'s and the merchant service's own `tsc`
/// assertions (`customer-views.ts`). The models are the generated ones, so a
/// field the service renames breaks this file at compile time.
void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  Future<void> settle(WidgetTester tester, {int frames = 30}) async {
    for (var i = 0; i < frames; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }
  }

  const id = '7f9c2b1e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';
  const shop = BusinessRef(id: id, name: 'Chai & Co');
  const brand = BusinessBrand(
    name: 'Chai & Co',
    logoUrl: null,
    accentColor: '#4F46E5',
    supportEmail: null,
    website: null,
    customMessage: null,
    termsUrl: null,
    verified: true,
  );

  const purchase = ActivityItem(
    id: id,
    kind: 'merchant_payment',
    direction: 'out',
    status: 'completed',
    asset: 'USD',
    amount: '50.00',
    fee: '0.00',
    total: '50.00',
    from: ActivityParty(name: 'Ayesha Khan', detail: '@ayesha', isSelf: true),
    to: ActivityParty(name: 'Chai & Co', detail: null, isSelf: false),
    counterparty: 'Chai & Co',
    counterpartyDetail: null,
    note: null,
    occurredAt: '2026-10-18T10:00:00.000Z',
    entryId: null,
    category: 'purchase',
  );

  final payment = BusinessPayment(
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
    disputeWindowEndsAt: DateTime.now().add(const Duration(days: 100)).toUtc().toIso8601String(),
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

  const subDetail = MySubscriptionDetail(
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
    paymentMethod: SavedMethod(id: id, method: 'wallet', status: 'active', createdAt: '2026-10-01T00:00:00.000Z'),
  );

  CheckoutSession session({String mode = 'live', String status = 'open'}) => CheckoutSession(
        id: id,
        mode: mode,
        status: status,
        source: 'link',
        asset: 'USD',
        amount: '12.50',
        description: 'Two coffees',
        lineItems: const [CheckoutLineItem(name: 'Coffee', quantity: 2, unitAmount: '6.25', amount: '12.50')],
        allowedMethods: const ['wallet', 'card'],
        savePaymentMethod: false,
        collectEmail: false,
        expiresAt: '2099-01-01T00:00:00.000Z',
        merchant: brand,
      );

  Future<ProviderContainer> open(WidgetTester tester, String location, {String locale = 'en', CheckoutSession? checkout}) async {
    final container = ProviderContainer(overrides: [
      paymentsRepoProvider.overrideWith((ref) => _FakePayments(ref.read(apiClientProvider), [purchase])),
      merchantRepoProvider.overrideWith((ref) => _FakeMerchant(ref.read(apiClientProvider), payment, dispute)),
      activityItemProvider.overrideWith((ref, _) async => purchase),
      myPaymentProvider.overrideWith((ref, _) async => payment),
      myDisputeProvider.overrideWith((ref, _) async => dispute),
      mySubscriptionsProvider.overrideWith((ref) async => [sub]),
      mySubscriptionProvider.overrideWith((ref, _) async => subDetail),
      mandatesProvider.overrideWith((ref) async => const [
            SavedWithBusiness(id: id, method: 'wallet', status: 'active', createdAt: '2026-10-01T00:00:00.000Z', merchant: shop),
          ]),
      checkoutSessionProvider.overrideWith((ref, _) async => checkout ?? session()),
      businessLinkProvider.overrideWith((ref, _) async => const BusinessLink(
            slug: 'AbC123xyz0',
            kind: 'static_qr',
            mode: 'live',
            title: 'Counter',
            asset: 'USD',
            minAmount: '1.00',
            maxAmount: '500.00',
            available: true,
            merchant: brand,
          )),
      businessInvoiceProvider.overrideWith((ref, _) async => const BusinessInvoice(
            number: 'INV-0042',
            mode: 'live',
            status: 'open',
            overdue: false,
            merchant: brand,
            billTo: InvoiceBillTo(name: 'Ayesha Khan'),
            asset: 'USD',
            items: [InvoiceLine(id: 'l-1', description: 'Consulting', quantity: '2', unitAmount: '150.00', taxRate: '0', subtotal: '300.00', tax: '0.00', total: '300.00')],
            subtotal: '300.00',
            tax: '0.00',
            taxLabel: 'Tax',
            total: '300.00',
            amountPaid: '0.00',
            amountDue: '300.00',
            dueAt: '2099-01-01T00:00:00.000Z',
            payments: [],
            payable: true,
            allowPartial: true,
            minimumPayment: '1.00',
            pdfUrl: 'http://localhost:3000/api/v1/checkout/invoices/x/pdf',
          )),
      subscriptionOfferProvider.overrideWith((ref, _) async => const SubscriptionOffer(
            id: id,
            mode: 'live',
            status: 'incomplete',
            merchant: brand,
            plan: OfferPlan(name: 'Daily brew', interval: 'month', intervalCount: 1, amount: '9.00'),
            quantity: 1,
            asset: 'USD',
            amount: '9.00',
            trialDays: 7,
            cancelAtPeriodEnd: false,
            action: 'start_trial',
            subscriberLinked: true,
            allowedMethods: ['wallet', 'card'],
            dayLengthSeconds: 86400,
          )),
      cardsProvider.overrideWith((ref) async => const <cards.Card>[]),
    ]);
    addTearDown(container.dispose);

    container.read(authControllerProvider.notifier).previewSession('user-1');
    if (locale != 'en') await container.read(localeProvider.notifier).set(Locale(locale));
    container.read(routerProvider).go(location);
    await tester.pumpWidget(UncontrolledProviderScope(container: container, child: const app.FinFusionApp()));
    await settle(tester);
    return container;
  }

  testWidgets('activity lists what moved, and filters it (screen 13)', (tester) async {
    await open(tester, '/activity');
    expect(find.text('Activity'), findsWidgets);
    expect(find.text('Chai & Co'), findsOneWidget);
    await tester.tap(find.byKey(const Key('filter-in')));
    await settle(tester, frames: 5);
    expect(find.text('Chai & Co'), findsNothing);
    expect(find.text('Nothing matches'), findsOneWidget);
  });

  testWidgets('a purchase offers a dispute, and the sheet asks what went wrong (screen 14)', (tester) async {
    await open(tester, '/activity/$id');
    expect(find.text('Transaction'), findsWidgets);
    await tester.scrollUntilVisible(find.byKey(const Key('open-dispute')), 300, scrollable: find.byType(Scrollable).first);
    expect(find.text('Your purchase from Chai & Co'), findsOneWidget);
    await tester.tap(find.byKey(const Key('open-dispute')));
    await settle(tester, frames: 10);
    expect(find.text('What went wrong?'), findsOneWidget);
    expect(find.byKey(const Key('reason-duplicate')), findsOneWidget);
    expect(find.byKey(const Key('dispute-amount')), findsOneWidget);
  });

  testWidgets('the disputes page lists a dispute and the purchases', (tester) async {
    await open(tester, '/disputes');
    expect(find.text('Disputes'), findsWidgets);
    expect(find.text('The business has replied'), findsWidgets);
    expect(find.byKey(const Key('dispute-purchase-$id')), findsOneWidget);
  });

  testWidgets('a dispute shows where it stands, the thread and the actions', (tester) async {
    await open(tester, '/disputes/$id');
    expect(find.text('Dispute with Chai & Co'), findsOneWidget);
    expect(find.byKey(const Key('dispute-standing')), findsOneWidget);
    await tester.scrollUntilVisible(find.byKey(const Key('withdraw-dispute')), 300, scrollable: find.byType(Scrollable).first);
    expect(find.text('courier-note.pdf'), findsOneWidget);
    expect(find.byKey(const Key('dispute-message')), findsOneWidget);
  });

  testWidgets('subscriptions list, and one subscription can be cancelled or paid another way', (tester) async {
    await open(tester, '/subscriptions');
    expect(find.textContaining('Daily brew'), findsOneWidget);
    await open(tester, '/subscriptions/$id');
    expect(find.byKey(const Key('cancel-subscription')), findsOneWidget);
    expect(find.byKey(const Key('change-method')), findsOneWidget);
  });

  testWidgets('saved methods list the business and stop it', (tester) async {
    await open(tester, '/saved-businesses');
    expect(find.text('Chai & Co'), findsOneWidget);
    expect(find.text('Stop'), findsOneWidget);
  });

  testWidgets('a checkout shows what is paid, to whom, and the pay button', (tester) async {
    await open(tester, '/checkout/$id');
    expect(find.text('Chai & Co'), findsWidgets);
    expect(find.byKey(const Key('checkout-pay')), findsOneWidget);
    expect(find.text('Pay 12.50 USD'), findsOneWidget);
  });

  testWidgets('a test checkout says it belongs on the web', (tester) async {
    await open(tester, '/checkout/$id', checkout: session(mode: 'test'));
    expect(find.text('A test checkout'), findsOneWidget);
    expect(find.byKey(const Key('checkout-pay')), findsNothing);
  });

  testWidgets('a counter QR asks for an amount inside its range', (tester) async {
    await open(tester, '/checkout/l/AbC123xyz0');
    expect(find.text('Counter'), findsOneWidget);
    await tester.enterText(find.byKey(const Key('link-amount')), '900');
    await settle(tester, frames: 3);
    expect(find.text('Between 1.00 USD and 500.00 USD'), findsWidgets);
  });

  testWidgets('an invoice shows what is owed and can be paid in part', (tester) async {
    await open(tester, '/invoice/Tok3nTok3n');
    expect(find.text('Invoice INV-0042'), findsOneWidget);
    expect(find.byKey(const Key('invoice-part')), findsOneWidget);
    expect(find.text('Pay 300.00 USD'), findsOneWidget);
  });

  testWidgets('a subscription offer with a trial starts the trial', (tester) async {
    await open(tester, '/subscribe/Tok3nTok3n');
    expect(find.text('7-day free trial'), findsOneWidget);
    await tester.scrollUntilVisible(find.byKey(const Key('offer-trial')), 300, scrollable: find.byType(Scrollable).first);
    expect(find.text('Start the free trial'), findsOneWidget);
  });

  testWidgets('in Urdu the screens are in Urdu, right to left', (tester) async {
    await open(tester, '/disputes', locale: 'ur');
    expect(find.text('تنازعات'), findsWidgets);
    final dir = Directionality.of(tester.element(find.text('تنازعات').first));
    expect(dir, TextDirection.rtl);
  });
}

class _FakePayments extends PaymentsRepo {
  _FakePayments(super.api, this.rows);
  final List<ActivityItem> rows;

  @override
  Future<({List<ActivityItem> rows, String? next})> activityPage({int limit = 25, String? cursor}) async => (rows: rows, next: null);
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
