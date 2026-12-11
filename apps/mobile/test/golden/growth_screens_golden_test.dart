import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:finfusion/core/growth_models.dart';
import 'package:finfusion/core/growth_repo.dart';
import 'package:finfusion/core/locale_provider.dart';
import 'package:finfusion/features/agent/agent_cash_screen.dart';
import 'package:finfusion/features/agent/agent_home_screen.dart';
import 'package:finfusion/features/grow/grow_hub_screen.dart';
import 'package:finfusion/features/grow/loan_detail_screen.dart';
import 'package:finfusion/features/grow/loans_screen.dart';
import 'package:finfusion/features/grow/missions_screen.dart';
import 'package:finfusion/features/grow/rewards_screen.dart';
import 'package:finfusion/theme/app_theme.dart';

/// Golden tests for the Grow tab and the agent app (M07, P7.7; doc 14 §5,
/// "Flutter goldens"): the hub (40), rewards (44), missions (45), the
/// nano-loan (47) and one loan (48), and the agent's dashboard (agent #2) and
/// cash-in form (agent #4) — each light, dark, in Urdu (right to left, real
/// Urdu strings) and at 320 px, where an overflow fails the pump.
///
/// The data goes through the generated models' `fromJson`, so a field renamed
/// in `services/engagement/src/views/wire-views.ts` breaks this file.
///
/// Regenerate deliberately with:
///   flutter test --update-goldens test/golden
void main() {
  const id = '7f9c2b1e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';
  const when = '2026-11-01T10:00:00.000Z';

  final agentJson = <String, dynamic>{
    'id': id,
    'agentCode': 'AG-7K2Q9',
    'qrPayload': 'finfusion://agent/AG-7K2Q9',
    'status': 'approved',
    'requestedKind': 'agent',
    'kind': 'agent',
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
    'subAgentCount': 0,
    'balances': {'asset': 'PKR', 'float': '48250.00', 'commission': '312.50', 'lowFloat': false},
    'createdAt': when,
  };
  Map<String, dynamic> tx(String kind, String direction, String amount, String status) => {
        'id': '$kind-$amount',
        'kind': kind,
        'status': status,
        'direction': direction,
        'asset': 'PKR',
        'amount': amount,
        'fee': kind == 'cash_out' ? '75.00' : '0.00',
        'commission': kind == 'cash_in' ? '25.00' : '45.00',
        'superAgentCommission': '0.00',
        'counterpartyAgentId': null,
        'customerUserId': 'c-1',
        'customerLabel': 'Ayesha K.',
        'total': amount,
        'codeExpiresAt': null,
        'attemptsLeft': null,
        'entryId': null,
        'failureCode': null,
        'failureMessage': null,
        'createdAt': when,
        'completedAt': when,
      };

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
  final me = AgentMe.fromJson({'agent': agentJson, 'eligible': true, 'tier': 'tier2'});
  final dashboard = AgentDashboard.fromJson({
    'agentCode': 'AG-7K2Q9',
    'status': 'approved',
    'asset': 'PKR',
    'float': '48250.00',
    'commission': '312.50',
    'lowFloat': false,
    'today': {
      'cashIn': {'count': 6, 'amount': '31000.00'},
      'cashOut': {'count': 3, 'amount': '12000.00'},
      'commission': '290.00',
    },
    'alerts': <Object>[],
    'recent': [tx('cash_in', 'out', '5000.00', 'posted'), tx('cash_out', 'in', '5000.00', 'posted')],
  });

  final hub = RewardsHub.fromJson({
    'asset': 'PKR',
    'campaigns': [
      {
        'code': 'BILLS10',
        'name': '10% back on electricity',
        'description': 'Pay your electricity bill and get 10% back.',
        'kind': 'cashback',
        'trigger': 'bill_paid',
        'category': 'electricity',
        'percent': 10,
        'maxPerGrant': '200.00',
        'endsAt': '2026-12-31T00:00:00.000Z',
      },
    ],
    'points': {'balance': 740, 'value': '74.00', 'earned': 940, 'redeemed': 200, 'minRedeem': 500, 'redeemable': true, 'rule': ''},
    'earned': {'cashback': '200.00', 'referrals': '300.00', 'promo': '100.00', 'missions': '0.00', 'total': '600.00'},
    'recent': <Object>[],
  });
  final grants = [
    RewardGrant.fromJson({
      'id': 'g-1',
      'kind': 'cashback',
      'campaign': {'code': 'BILLS10', 'name': '10% back on electricity'},
      'status': 'posted',
      'asset': 'PKR',
      'amount': '200.00',
      'basis': '2000.00',
      'description': 'LESCO bill',
      'createdAt': when,
    }),
  ];
  final points = [
    PointsEntry.fromJson({'id': 'p-1', 'kind': 'earn', 'points': 20, 'value': '2.00', 'status': 'posted', 'description': 'LESCO bill', 'createdAt': when}),
  ];
  final missions = [
    Mission.fromJson({
      'code': 'PAY3BILLS',
      'title': 'Pay three bills this week',
      'description': 'Any biller counts.',
      'metric': 'bill',
      'period': 'week',
      'periodKey': '2026-W45',
      'target': 3,
      'progress': 2,
      'complete': false,
      'claimed': false,
      'claimable': false,
      'reward': {'kind': 'points', 'points': 100, 'amount': null},
      'streak': 2,
      'resetsAt': '2026-11-16T19:00:00.000Z',
    }),
  ];
  final loanJson = <String, dynamic>{
    'id': id,
    'status': 'active',
    'asset': 'PKR',
    'principal': '5000.00',
    'charge': '250.00',
    'total': '5250.00',
    'outstanding': '2625.00',
    'principalDue': '2500.00',
    'chargeDue': '125.00',
    'lateFeeDue': '0.00',
    'writtenOff': '0.00',
    'score': 640,
    'band': 'C',
    'disbursedAt': when,
    'dueAt': '2026-12-01T10:00:00.000Z',
    'defaultAt': '2026-12-31T10:00:00.000Z',
    'closedAt': null,
    'defaultedAt': null,
    'dayLengthSeconds': 86400,
    'installments': [
      {'seq': 1, 'dueAt': '2026-11-16T10:00:00.000Z', 'principal': '2500.00', 'charge': '125.00', 'lateFee': '0.00', 'amount': '2625.00', 'status': 'paid', 'paidLate': false, 'paidAt': when},
      {'seq': 2, 'dueAt': '2026-12-01T10:00:00.000Z', 'principal': '2500.00', 'charge': '125.00', 'lateFee': '0.00', 'amount': '2625.00', 'status': 'due', 'paidLate': false, 'paidAt': null},
    ],
    'nextInstallment': {'seq': 2, 'dueAt': '2026-12-01T10:00:00.000Z', 'amount': '2625.00', 'overdue': false},
    'repayments': [
      {'id': 'r-1', 'amount': '2625.00', 'status': 'posted', 'afterWriteOff': false, 'createdAt': when},
    ],
    'createdAt': when,
  };
  final loan = Loan.fromJson(loanJson);
  final eligibility = Eligibility.fromJson({
    'eligible': true,
    'reasons': <Object>[],
    'score': 640,
    'band': 'C',
    'limit': '10000.00',
    'factors': [
      {'key': 'kyc_tier', 'points': 100, 'detail': 'Identity verified to tier2'},
      {'key': 'account_age', 'points': 60, 'detail': '30 days since your first money movement'},
      {'key': 'activity', 'points': 90, 'detail': '30 money movements in the last 90 days'},
      {'key': 'balance', 'points': 40, 'detail': 'Average balance Rs 40,000 over 30 days'},
      {'key': 'income', 'points': 50, 'detail': 'Money came in during 10 of the last 12 weeks'},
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
      'dayLengthSeconds': 86400,
      'accelerated': false,
      'example': null,
    },
    'openLoan': null,
  });

  List<Override> overrides() => [
        agentMeProvider.overrideWith((ref) async => me),
        agentDashboardProvider.overrideWith((ref) async => dashboard),
        rewardsHubProvider.overrideWith((ref) async => hub),
        rewardsSeriesProvider.overrideWith((ref, _) async => rewardsSeries),
        grantsProvider.overrideWith((ref) async => grants),
        pointsProvider.overrideWith((ref) async => points),
        missionsProvider.overrideWith((ref) async => missions),
        eligibilityProvider.overrideWith((ref) async => eligibility),
        loansProvider.overrideWith((ref) async => [loan]),
        loanProvider.overrideWith((ref, _) async => loan),
      ];

  Future<void> settle(WidgetTester tester) async {
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    await tester.pump(const Duration(milliseconds: 400));
  }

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
    'grow_hub': const GrowHubScreen(),
    'rewards': const RewardsScreen(),
    'missions': const MissionsScreen(),
    'loans': const LoansScreen(),
    'loan_detail': const LoanDetailScreen(id: id),
    'agent_home': const AgentHomeScreen(),
    'agent_cash_in': const AgentCashScreen(kind: 'cash_in'),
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
        expect(tester.takeException(), isNull);
        await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/${name}_320.png'));
      });
    });
  }
}
