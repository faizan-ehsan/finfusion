import 'dart:convert';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/api_client.dart';
import '../core/providers.dart';
import '../main.dart' show FinFusionApp;
import 'fixtures.g.dart';

/// A second entrypoint that renders the real app against captured API data.
///
/// ## The problem it solves
///
/// Eleven Pay screens were built, analysed clean, and confirmed rendering at
/// phone width — with not one of them ever seen containing data, because that
/// needs a signed-in session. P3.9 is the standing proof that this gap matters:
/// eighteen defects hid behind a clean build there, and every one of them was
/// found by looking at a rendered screen.
///
/// ## Why this is not a back door
///
/// Nothing here is reachable from the shipped app. `main.dart` is untouched;
/// this is a separate `--target`, built to a separate directory, and the fake
/// client lives in a folder the production entrypoint never imports. There is no
/// runtime flag, no query parameter and no environment variable that turns the
/// real app into this one — which matters, because an auth bypass that ships is
/// a vulnerability regardless of how carefully it is gated.
///
///     flutter build web --target lib/preview/preview_main.dart \
///       --output build/preview
///
/// ## What it actually verifies
///
/// Only the transport is replaced. The repository, the generated models, the
/// JSON parsing, the widgets and the layout are all the production code running
/// the production path. A screen that renders wrong here renders wrong for a
/// real user — which is exactly the property a preview needs and a mock-widget
/// gallery does not have.
void main() {
  // Show build failures instead of swallowing them.
  //
  // In a release build Flutter's default `ErrorWidget` is a blank grey box, so a
  // widget that throws looks identical to one that has no data — which cost a
  // debugging round on the transfer and request detail screens: both rendered an
  // app bar over an empty body, with no spinner, no error, and nothing to go on.
  //
  // A verification harness that hides the exception is worth very little, so
  // this one prints it. Only the preview is affected; the shipped app keeps
  // Flutter's default, because a user should never be shown a stack trace.
  ErrorWidget.builder = (details) => Material(
        color: const Color(0xFFFFF1F2),
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(16),
          child: Text(
            '${details.exceptionAsString()}\n\n${details.stack ?? ''}',
            style: const TextStyle(fontSize: 10, height: 1.35, color: Color(0xFF9F1239)),
          ),
        ),
      );

  runApp(
    ProviderScope(
      overrides: [
        apiClientProvider.overrideWithValue(FixtureApiClient()),
      ],
      child: const _PreviewBoot(),
    ),
  );
}

/// Marks the session authenticated before the first frame.
///
/// The router guard added in this phase sends anyone unhydrated to `/splash`,
/// which is correct and is the reason the previous screenshots were all of a
/// login form. Seeding the state here satisfies the guard honestly rather than
/// disabling it — so the preview exercises the same guard the app ships with.
class _PreviewBoot extends ConsumerStatefulWidget {
  const _PreviewBoot();

  @override
  ConsumerState<_PreviewBoot> createState() => _PreviewBootState();
}

class _PreviewBootState extends ConsumerState<_PreviewBoot> {
  @override
  void initState() {
    super.initState();
    // Synchronously, and *before* the first build of `FinFusionApp`.
    //
    // Doing this in a post-frame callback instead cost a debugging round: the
    // router is created the first time `FinFusionApp` builds, and deferring
    // meant it was built once with an unhydrated session, took the guard's
    // `/splash` branch, and then sat there — because go_router had already
    // consumed the browser's initial route and `initialLocation` won. Every
    // deep link landed on the splash screen regardless of the URL.
    ref.read(authControllerProvider.notifier).previewSession(FixtureApiClient.meUserId);
  }

  @override
  Widget build(BuildContext context) => const FinFusionApp();
}

/// Answers from captured fixtures instead of the network.
///
/// Paths are matched in the order written, longest-specific first, because
/// `/transfers/:id` and `/transfers?limit=50` differ only in what follows the
/// prefix and a careless `startsWith` would hand a list to a detail screen.
class FixtureApiClient extends ApiClient {
  /// The user the fixtures were captured as. The request-detail screen branches
  /// on `requesterUserId == me` to decide between "remind/cancel" and
  /// "pay/decline", so getting this wrong would show the wrong half of the
  /// screen and look like a bug in the screen.
  static const meUserId = 'preview-user';

  late final Map<String, dynamic> _activity = _decode('activity');
  late final Map<String, dynamic> _favorites = _decode('favorites');
  late final Map<String, dynamic> _recents = _decode('recents');
  late final Map<String, dynamic> _transfers = _decode('transfers');
  late final Map<String, dynamic> _links = _decode('links');
  late final Map<String, dynamic> _requests = _decode('requests');
  late final Map<String, dynamic> _scheduled = _decode('scheduled');

  Map<String, dynamic> _decode(String name) {
    final raw = kFixtures[name];
    if (raw == null) return const {};
    final d = jsonDecode(raw);
    return d is Map<String, dynamic> ? d : {'rows': d};
  }

  List<dynamic> _rowsOf(Map<String, dynamic> m) =>
      (m['rows'] ?? m['items'] ?? m['data'] ?? const []) as List<dynamic>;

  /// The first row of a list fixture, so detail screens have something real to
  /// show rather than a hand-invented record that no server ever produced.
  Map<String, dynamic>? _firstOf(Map<String, dynamic> m) {
    final rows = _rowsOf(m);
    return rows.isEmpty ? null : Map<String, dynamic>.from(rows.first as Map);
  }

  @override
  Future<Map<String, dynamic>> get(String path, {bool auth = true}) async {
    // A little latency, so loading states are actually exercised. Instant
    // responses hide a spinner that never stops or a layout that jumps.
    await Future<void>.delayed(const Duration(milliseconds: 180));
    final p = path.split('?').first;

    if (p == '/activity') return _activity;
    if (p.startsWith('/activity/')) {
      final id = p.split('/')[2];
      for (final r in _rowsOf(_activity)) {
        if ((r as Map)['id'] == id) return Map<String, dynamic>.from(r);
      }
      return _firstOf(_activity) ?? const {};
    }

    if (p == '/payments/favorites') return _favorites;
    if (p == '/payments/recents') return _recents;

    if (p == '/payments/requests') return _requests;
    if (p.startsWith('/payments/requests/')) {
      final id = p.split('/')[3];
      for (final r in _rowsOf(_requests)) {
        if ((r as Map)['id'] == id) return Map<String, dynamic>.from(r);
      }
      return _firstOf(_requests) ?? const {};
    }

    if (p == '/links') return _links;

    if (p == '/scheduled') return _scheduled;
    if (p.endsWith('/runs')) return const {'rows': []};
    if (p.startsWith('/scheduled/')) {
      final id = p.split('/')[2];
      for (final r in _rowsOf(_scheduled)) {
        if ((r as Map)['id'] == id) return Map<String, dynamic>.from(r);
      }
      return _firstOf(_scheduled) ?? const {};
    }

    if (p == '/transfers/bank/my-iban') {
      return {'iban': 'PK36SCBL0000001123456702', 'formatted': 'PK36 SCBL 0000 0011 2345 6702'};
    }
    if (p == '/transfers/bank/quote') {
      // Shaped exactly like the live quote: `rails`, not `options`, and a
      // `maxUsd` ceiling rather than an `available` flag. Both were guessed
      // wrong in the web client and left every rail permanently disabled.
      return {
        'asset': 'USD',
        'amount': '250.00',
        'rails': [
          {
            'rail': 'ach',
            'label': 'Standard',
            'description': 'Cheapest, arrives next business day',
            'fee': '0',
            'total': '250.00',
            'etaSeconds': 86400,
            'maxUsd': '100000',
          },
          {
            'rail': 'rtgs',
            'label': 'Instant',
            'description': 'Arrives in minutes',
            'fee': '1.50',
            'total': '251.50',
            'etaSeconds': 300,
            'maxUsd': '25000',
          },
        ],
      };
    }
    if (p == '/transfers') return _transfers;
    if (p.startsWith('/transfers/')) {
      final id = p.split('/')[2];
      for (final r in _rowsOf(_transfers)) {
        if ((r as Map)['id'] == id) return Map<String, dynamic>.from(r);
      }
      return _firstOf(_transfers) ?? const {};
    }

    if (p == '/profile') return {'tag': 'preview', 'displayName': 'Preview User', 'userId': meUserId};
    if (p == '/wallets' || p == '/money/wallets') {
      return {
        'rows': [
          {'asset': 'USD', 'available': '4820.55', 'pending': '0', 'total': '4820.55'},
          {'asset': 'EUR', 'available': '310.00', 'pending': '0', 'total': '310.00'},
        ],
      };
    }

    return const {};
  }

  @override
  Future<Map<String, dynamic>> post(String path,
      {Object? body, bool auth = true, Map<String, String>? headers}) async {
    await Future<void>.delayed(const Duration(milliseconds: 220));

    if (path == '/transfers/bank/title-fetch') {
      return {
        'iban': 'PK36SCBL0000001123456702',
        'formatted': 'PK36 SCBL 0000 0011 2345 6702',
        // `bankName`, not `bank`. The field the web client guessed at.
        'title': 'AYESHA IQBAL',
        'bankName': 'Standard Chartered Pakistan',
        'internal': false,
      };
    }
    if (path == '/payments/resolve') {
      return {
        'userId': 'preview-recipient',
        'displayName': 'Bilal Hassan',
        'tag': 'bilal',
        'matchedOn': 'tag',
      };
    }

    // Writes are refused rather than faked.
    //
    // A preview that pretends a payment succeeded teaches the reviewer that it
    // works, which is the opposite of what a verification tool is for. The
    // error surfaces through the same envelope the real API uses, so the
    // screen's error handling gets exercised too.
    throw DioException(
      requestOptions: RequestOptions(path: path),
      response: Response<dynamic>(
        requestOptions: RequestOptions(path: path),
        statusCode: 422,
        data: {
          'error': {
            'code': 'preview_mode',
            'message': 'Preview build — this would send real money, so it does not run.',
          }
        },
      ),
    );
  }

  @override
  Future<Map<String, dynamic>> patch(String path, {Object? body, bool auth = true}) async =>
      _firstOf(_scheduled) ?? const {};

  @override
  Future<void> del(String path, {bool auth = true}) async {}
}
