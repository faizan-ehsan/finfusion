import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

import 'package:finfusion/core/growth_models.dart';
import 'package:finfusion/core/growth_repo.dart';
import 'package:finfusion/core/locale_provider.dart';
import 'package:finfusion/core/providers.dart';
import 'package:finfusion/main.dart' as app;
import 'package:finfusion/router.dart';

/// The Grow tab and the agent app (M07, P7.7) inside the real app, on a
/// device: routed by the real router, themed by the real theme, with the
/// engagement service's answers faked at the provider. Each test walks what a
/// person would tap — the hub to rewards, the loan's offer and terms, the
/// agent's drawer and the cash-in form — and one runs the agent app in Urdu.
///
/// The money paths themselves (a cash-in moving float, a loan paying out)
/// are walked against the live stack by `verify-agents.mjs` and
/// `verify-loans-statements.mjs`; this is about the screens a person sees.
void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  Future<void> settle(WidgetTester tester, {int frames = 30}) async {
    for (var i = 0; i < frames; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }
  }

  const id = '7f9c2b1e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';
  const when = '2026-11-01T10:00:00.000Z';

  final rewardsSeries = RewardsSeries.fromJson({
    'asset': 'PKR',
    'days': 30,
    'series': [
      for (var i = 0; i < 30; i++)
        {
          'day': '2026-10-${(i + 1).toString().padLeft(2, '0')}',
          'cashback': i % 5 == 0 ? '150.00' : '0.00',
          'referrals': i == 12 ? '200.00' : '0.00',
          'promo': '0.00',
          'missions': '0.00',
          'total': i % 5 == 0 ? '150.00' : (i == 12 ? '200.00' : '0.00'),
          'points': i % 5 == 0 ? 15 : 0,
        },
    ],
    'totals': {'earned': '1100.00', 'points': 90},
  });
  final me = AgentMe.fromJson({
    'agent': {
      'id': id,
      'agentCode': 'AG-7K2Q9',
      'qrPayload': 'finfusion://agent/AG-7K2Q9',
      'status': 'approved',
      'requestedKind': 'super_agent',
      'kind': 'super_agent',
      'ownerUserId': 'user-1',
      'businessName': 'Bismillah Mobile Shop',
      'shopAddress': 'Shop 4, Main Bazaar',
      'city': 'Lahore',
      'phone': '+923001234567',
      'parent': null,
      'invited': false,
      'documents': <Object>[],
      'agreementAcceptedAt': when,
      'submittedAt': when,
      'decidedAt': when,
      'decisionNote': null,
      'subAgentCount': 1,
      'balances': {'asset': 'PKR', 'float': '48250.00', 'commission': '312.50', 'lowFloat': false},
      'createdAt': when,
    },
    'eligible': true,
    'tier': 'tier2',
  });
  final dashboard = AgentDashboard.fromJson({
    'agentCode': 'AG-7K2Q9',
    'status': 'approved',
    'asset': 'PKR',
    'float': '48250.00',
    'commission': '312.50',
    'lowFloat': true,
    'today': {
      'cashIn': {'count': 6, 'amount': '31000.00'},
      'cashOut': {'count': 3, 'amount': '12000.00'},
      'commission': '290.00',
    },
    'alerts': [
      {'kind': 'low_float', 'message': 'Your float is low.'},
    ],
    'recent': <Object>[],
  });
  final hub = RewardsHub.fromJson({
    'asset': 'PKR',
    'campaigns': <Object>[],
    'points': {'balance': 740, 'value': '74.00', 'earned': 940, 'redeemed': 200, 'minRedeem': 500, 'redeemable': true, 'rule': ''},
    'earned': {'cashback': '200.00', 'referrals': '300.00', 'promo': '100.00', 'missions': '0.00', 'total': '600.00'},
    'recent': <Object>[],
  });
  final eligibility = Eligibility.fromJson({
    'eligible': true,
    'reasons': <Object>[],
    'score': 640,
    'band': 'C',
    'limit': '10000.00',
    'factors': [
      {'key': 'kyc_tier', 'points': 100, 'detail': 'Identity verified to tier2'},
    ],
    'version': 'v0-rules',
    'offer': {
      'asset': 'PKR',
      'min': '1000.00',
      'max': '10000.00',
      'chargePercent': 5,
      'termDays': 30,
      'installments': 2,
      'lateFee': '100.00',
      'defaultAfterDays': 30,
      'dayLengthSeconds': 60,
      'accelerated': true,
      'example': null,
    },
    'openLoan': null,
  });

  Future<void> open(WidgetTester tester, String location, {String locale = 'en'}) async {
    final container = ProviderContainer(overrides: [
      agentMeProvider.overrideWith((ref) async => me),
      agentDashboardProvider.overrideWith((ref) async => dashboard),
      rewardsHubProvider.overrideWith((ref) async => hub),
      rewardsSeriesProvider.overrideWith((ref, _) async => rewardsSeries),
      grantsProvider.overrideWith((ref) async => const <RewardGrant>[]),
      pointsProvider.overrideWith((ref) async => const <PointsEntry>[]),
      eligibilityProvider.overrideWith((ref) async => eligibility),
      loansProvider.overrideWith((ref) async => const <Loan>[]),
    ]);
    addTearDown(container.dispose);
    container.read(authControllerProvider.notifier).previewSession('user-1');
    if (locale != 'en') await container.read(localeProvider.notifier).set(Locale(locale));
    container.read(routerProvider).go(location);
    await tester.pumpWidget(UncontrolledProviderScope(container: container, child: const app.FinFusionApp()));
    await settle(tester);
  }

  testWidgets('the Grow hub leads to every growth feature (screen 40)', (tester) async {
    await open(tester, '/grow');
    expect(find.text('740'), findsOneWidget);
    for (final k in ['savings', 'rewards', 'missions', 'referrals', 'loans', 'statements', 'agent']) {
      expect(find.byKey(Key('grow-$k')), findsOneWidget, reason: k);
    }
    await tester.tap(find.byKey(const Key('grow-rewards')));
    await settle(tester);
    // Section headings are drawn in capitals.
    expect(find.text('TURN POINTS INTO MONEY'), findsOneWidget);
  });

  testWidgets('the nano-loan shows the score, the offer for the amount typed, and the terms (47)', (tester) async {
    await open(tester, '/loans');
    expect(find.text('640'), findsOneWidget);
    expect(find.text('Identity verified'), findsOneWidget);
    await tester.scrollUntilVisible(find.byKey(const Key('loan-amount')), 300, scrollable: find.byType(Scrollable).first);
    await tester.enterText(find.descendant(of: find.byKey(const Key('loan-amount')), matching: find.byType(EditableText)), '2000');
    await settle(tester, frames: 5);
    expect(find.textContaining('2,100.00'), findsOneWidget);
    expect(find.textContaining('one loan day lasts 60 seconds'), findsOneWidget);
  });

  testWidgets('the agent app opens on the day, with its alert and both cash buttons (agent #2)', (tester) async {
    await open(tester, '/agent');
    expect(find.text('Today at the counter'), findsOneWidget);
    expect(find.text('Your float is low'), findsOneWidget);
    expect(find.byKey(const Key('agent-cash-in')), findsOneWidget);
    expect(find.byKey(const Key('agent-cash-out')), findsOneWidget);
    await tester.tap(find.byKey(const Key('agent-cash-in')));
    await settle(tester);
    expect(find.byKey(const Key('cash-customer')), findsOneWidget);
    expect(find.byKey(const Key('cash-send-code')), findsOneWidget);
  });

  testWidgets('a super-agent\'s drawer has the network pages', (tester) async {
    await open(tester, '/agent');
    await tester.tap(find.byTooltip('Open navigation menu'));
    await settle(tester, frames: 10);
    expect(find.byKey(const Key('agent-nav--agent-network')), findsOneWidget);
    expect(find.byKey(const Key('agent-nav--agent-network-float')), findsOneWidget);
  });

  testWidgets('the agent app in Urdu reads right to left', (tester) async {
    await open(tester, '/agent', locale: 'ur');
    expect(find.text('آج کاؤنٹر پر'), findsOneWidget);
    expect(Directionality.of(tester.element(find.byType(Scaffold).first)), TextDirection.rtl);
  });
}
