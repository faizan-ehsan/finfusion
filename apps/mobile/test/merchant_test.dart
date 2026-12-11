import 'dart:io';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:finfusion/core/i18n/i18n.dart';
import 'package:finfusion/core/merchant_models.dart';
import 'package:finfusion/core/merchant_repo.dart';
import 'package:finfusion/core/pay_links.dart';
import 'package:finfusion/features/business/business_widgets.dart';
import 'package:finfusion/live_notifications.dart';

/// The customer's side of the merchant suite on the phone (P6.11): the pieces
/// with rules in them, without a widget tree — where a scanned or pasted link
/// leads, where a business's notice leads, which refusals are translated, the
/// mirrors of the service's constants, and the generated models against the
/// shapes the service sends.
///
/// Like `apps/web/src/lib/__tests__/customer-merchant.spec.ts`, some of these
/// read the service's source: a mirror checked only against itself drifts the
/// day the original changes.
void main() {
  String read(String path) => File('../../$path').readAsStringSync();
  String tEn(String key, [Map<String, Object?>? vars]) => translate('en', key, vars);
  String tUr(String key, [Map<String, Object?>? vars]) => translate('ur', key, vars);
  const id = '7f9c2b1e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';

  group('a pay link', () {
    test('opens the matching screen of this app, whatever host it names', () {
      expect(payLinkRoute('http://localhost:3000/checkout/l/AbC123xyz0'), '/checkout/l/AbC123xyz0');
      expect(payLinkRoute('https://pay.example/checkout/$id'), '/checkout/$id');
      expect(payLinkRoute('https://finfusion.app/invoice/Tok3nTok3nTok3nTok3nTok3'), '/invoice/Tok3nTok3nTok3nTok3nTok3');
      expect(payLinkRoute('https://finfusion.app/subscribe/Tok3nTok3nTok3nTok3nTok3'), '/subscribe/Tok3nTok3nTok3nTok3nTok3');
    });

    test('is refused when it is anything else — never a path someone could bend', () {
      expect(payLinkRoute('@ayesha'), isNull);
      expect(payLinkRoute('javascript:alert(1)'), isNull);
      expect(payLinkRoute('https://evil.example/login?next=/checkout/$id'), isNull);
      expect(payLinkRoute('https://evil.example/checkout/not-an-id'), isNull);
      expect(payLinkRoute('https://evil.example/invoice/..%2Fadmin'), isNull);
      expect(payLinkRoute('https://evil.example/checkout/l/a'), isNull);
    });
  });

  group('a business\'s notice to its customer', () {
    test('opens the dispute it is about, only by a real id', () {
      expect(routeForNotification('merchant.dispute_business_replied', {'disputeId': id}), '/disputes/$id');
      expect(routeForNotification('merchant.dispute_business_replied', {'disputeId': '../x'}), isNull);
      // The business's team gets its own template for the same event.
      expect(routeForNotification('merchant.dispute_opened', {'disputeId': id}), isNull);
    });

    test('opens a subscription or an invoice by its path, and a charge at the saved methods', () {
      expect(routeForNotification('merchant.subscription_payment_failed', {'manageUrl': 'http://localhost:3000/subscribe/Tok3nTok3n'}),
          '/subscribe/Tok3nTok3n');
      expect(routeForNotification('merchant.subscription_charged', {}), '/subscriptions');
      expect(routeForNotification('merchant.invoice_sent', {'invoiceUrl': 'https://x.example/invoice/Tok3nTok3n'}), '/invoice/Tok3nTok3n');
      expect(routeForNotification('merchant.charged_you', {}), '/saved-businesses');
      expect(routeForNotification('merchant.refund_received', {'method': 'wallet', 'paymentId': id}), '/activity/$id');
      expect(routeForNotification('merchant.refund_received', {'method': 'card', 'paymentId': id}), '/activity');
    });

    test('names only templates the notification service has', () {
      final templates = read('services/notification/src/templates/templates.ts');
      for (final key in [
        'merchant.dispute_business_replied',
        'merchant.dispute_submitted_customer',
        'merchant.dispute_refunded_customer',
        'merchant.dispute_declined_customer',
        'merchant.subscription_charged',
        'merchant.subscription_payment_failed',
        'merchant.subscription_ended_unpaid',
        'merchant.subscription_trial_ending',
        'merchant.charged_you',
        'merchant.refund_received',
        'merchant.invoice_sent',
        'merchant.invoice_reminder',
      ]) {
        expect(templates.contains("'$key':"), isTrue, reason: key);
      }
    });
  });

  group('refusals', () {
    test('every translated code has its words in both languages, and nothing else is in the family', () {
      for (final code in bizFailureCodes) {
        expect(en['biz.fail.$code'], isNotNull, reason: code);
        expect(ur['biz.fail.$code'], isNotNull, reason: code);
      }
      final family = en.keys.where((k) => k.startsWith('biz.fail.')).map((k) => k.substring(9)).toSet()..remove('generic');
      expect(family, bizFailureCodes);
    });

    test('the dispute codes are ones the disputes service sends', () {
      final service = read('services/merchant/src/disputes/disputes.service.ts');
      for (final code in ['payment_not_succeeded', 'dispute_window_closed', 'already_disputed', 'refund_in_flight', 'exceeds_disputable', 'resolved', 'stale', 'chargeback']) {
        expect(service.contains("issue: '$code'"), isTrue, reason: code);
      }
    });

    test('reach an Urdu reader in Urdu, and an unknown one in the server\'s words', () {
      DioException refusal(String issue, String message) => DioException(
            requestOptions: RequestOptions(path: '/x'),
            response: Response(
              requestOptions: RequestOptions(path: '/x'),
              statusCode: 409,
              data: {
                'error': {
                  'code': 'conflict',
                  'message': message,
                  'details': [
                    {'issue': issue}
                  ],
                }
              },
            ),
          );
      expect(bizError(tUr, refusal('already_disputed', 'This payment is already being disputed.')), tUr('biz.fail.already_disputed'));
      expect(bizError(tEn, refusal('mystery', 'Something specific.')), 'Something specific.');
      expect(bizFailureText(tEn, const PaymentFailure(code: 'card_declined', message: 'Declined')), tEn('biz.fail.card_declined'));
      expect(bizFailureText(tEn, null), tEn('biz.fail.generic'));
    });

    test('a step-up request is recognised by its code', () {
      final e = DioException(
        requestOptions: RequestOptions(path: '/x'),
        response: Response(requestOptions: RequestOptions(path: '/x'), statusCode: 403, data: {
          'error': {'code': 'step_up_required', 'message': 'Confirm it is you'}
        }),
      );
      expect(isStepUpRequired(e), isTrue);
      expect(isStepUpRequired(Exception('x')), isFalse);
    });
  });

  group('mirrors of the service', () {
    test('the reasons are exactly the ones the service accepts from a customer', () {
      final math = read('services/merchant/src/disputes/math.ts');
      final list = RegExp(r'CUSTOMER_REASONS = \[([^\]]+)\]').firstMatch(math)!.group(1)!;
      expect(disputeReasons, RegExp(r"'([a-z_]+)'").allMatches(list).map((m) => m.group(1)).toList());
    });

    test('the dispute window is the service\'s', () {
      final math = read('services/merchant/src/disputes/math.ts');
      expect(int.parse(RegExp(r'DISPUTE_WINDOW_DAYS = (\d+)').firstMatch(math)!.group(1)!), disputeWindowDays);
    });
  });

  group('money and cadence', () {
    test('an amount is read at the currency\'s own precision', () {
      expect(minorOf('12.50', 2), BigInt.from(1250));
      expect(minorOf('12.505', 2), isNull);
      expect(minorOf('0.00', 2), isNull);
      expect(minorOf('1000', 0), BigInt.from(1000));
      expect(minorOf('abc', 2), isNull);
    });

    test('how often a plan bills, in either language', () {
      expect(everyText(tEn, 'month', 1), 'every month');
      expect(everyText(tEn, 'week', 2), 'every 2 weeks');
      expect(everyText(tEn, 'year', 1), 'every year');
      expect(everyText(tUr, 'month', 3), tUr('biz.every.months', {'count': 3}));
    });
  });

  group('the generated models', () {
    test('decode what the service sends a customer about a payment and its dispute', () {
      final p = BusinessPayment.fromJson({
        'id': id,
        'object': 'payment',
        'merchant': {'id': id, 'name': 'Chai & Co'},
        'method': 'wallet',
        'asset': 'USD',
        'amount': '50.00',
        'refunded': '0.00',
        'disputed': '0.00',
        'description': 'Desk lamp',
        'paidAt': '2026-10-18T10:00:00.000Z',
        'card': null,
        'dispute': {'id': id, 'state': 'open'},
        'disputable': '0.00',
        'disputeWindowEndsAt': '2027-02-15T10:00:00.000Z',
      });
      expect(p.merchant.name, 'Chai & Co');
      expect(p.dispute!.state, 'open');

      final d = CustomerDisputeDetail.fromJson({
        'id': id,
        'object': 'dispute',
        'mode': 'live',
        'paymentId': id,
        'source': 'customer',
        'reasonCode': 'not_received',
        'reason': 'The lamp never arrived.',
        'state': 'evidence',
        'active': true,
        'method': 'wallet',
        'asset': 'USD',
        'amount': '50.00',
        'evidenceDueAt': '2026-10-25T10:00:00.000Z',
        'submittedAt': null,
        'outcome': null,
        'decidedBy': null,
        'decisionNote': null,
        'createdAt': '2026-10-18T10:00:00.000Z',
        'resolvedAt': null,
        'merchant': {'id': id, 'name': 'Chai & Co'},
        'repaid': '0.00',
        'payment': {'id': id, 'amount': '50.00', 'method': 'wallet', 'description': 'Desk lamp', 'orderReference': null, 'paidAt': null, 'card': null},
        'thread': [
          {'id': id, 'party': 'customer', 'kind': 'state', 'body': null, 'file': null, 'state': {'from': null, 'to': 'open'}, 'createdAt': '2026-10-18T10:00:00.000Z'},
          {'id': id, 'party': 'merchant', 'kind': 'file', 'body': 'Courier note', 'file': {'name': 'note.pdf', 'contentType': 'application/pdf', 'size': 2048}, 'state': null, 'createdAt': '2026-10-18T11:00:00.000Z'},
        ],
        'actions': ['respond', 'upload', 'withdraw'],
      });
      expect(d.thread.last.file!.name, 'note.pdf');
      expect(d.actions, contains('withdraw'));
    });
  });
}
