import 'package:dio/dio.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'i18n/i18n.dart';

/// Base URL of the API gateway. For Flutter web (Chrome) in dev this points at
/// the gateway on localhost:8080; override with --dart-define=API_BASE=...
const String kApiBase = String.fromEnvironment('API_BASE', defaultValue: 'http://localhost:8080/api/v1');

/// Thin API client over Dio with in-memory access token, secure-storage refresh
/// token, and a single silent refresh-on-401 retry.
class ApiClient {
  ApiClient() {
    _dio = Dio(BaseOptions(baseUrl: kApiBase, contentType: 'application/json'));
    _dio.interceptors.add(InterceptorsWrapper(
      onRequest: (options, handler) {
        if (_accessToken != null && options.extra['auth'] != false) {
          options.headers['authorization'] = 'Bearer $_accessToken';
        }
        handler.next(options);
      },
      onError: (e, handler) async {
        if (e.response?.statusCode == 401 && e.requestOptions.extra['retried'] != true) {
          if (await _tryRefresh()) {
            final req = e.requestOptions..extra['retried'] = true;
            req.headers['authorization'] = 'Bearer $_accessToken';
            try {
              final r = await _dio.fetch<dynamic>(req);
              return handler.resolve(r);
            } catch (_) {}
          }
        }
        handler.next(e);
      },
    ));
  }

  late final Dio _dio;
  final _storage = const FlutterSecureStorage();
  String? _accessToken;
  static const _refreshKey = 'ff_refresh';

  void setAccessToken(String? t) => _accessToken = t;

  /// The current access token, for the one consumer that cannot go through
  /// Dio: the notification socket's handshake (P5.11).
  String? get accessToken => _accessToken;

  /// The gateway's origin — `kApiBase` without `/api/v1` — where the
  /// notification socket lives at `/ws/notifications`.
  static String get origin => kApiBase.replaceFirst(RegExp(r'/api/v1/?$'), '');

  /// Persists the refresh token, or clears it.
  ///
  /// Swallows a storage failure for the same reason [getRefreshToken] does. A
  /// write that fails costs the user a re-login next launch; a write that throws
  /// out of `logout()` leaves them looking at a screen that will not respond.
  Future<void> setRefreshToken(String? t) async {
    try {
      if (t == null) {
        await _storage.delete(key: _refreshKey);
      } else {
        await _storage.write(key: _refreshKey, value: t);
      }
    } catch (_) {
      // Keychain or keystore unavailable — see `getRefreshToken`.
    }
  }

  /// The stored refresh token, or null — including when storage itself failed.
  ///
  /// ## Why this cannot be allowed to throw
  ///
  /// `SplashScreen` awaits `hydrate()` inside a post-frame callback and routes
  /// on the line after. `hydrate()`'s first statement is this call, and it was
  /// outside any `try`. So when the platform channel raised — a corrupt Android
  /// keystore after an OS update, a Keychain the device will not unlock, or a
  /// plugin that simply is not registered — the exception escaped the callback,
  /// `router.go` never ran, and **the app sat on the splash screen forever**.
  /// No error, no route, nothing to tap.
  ///
  /// That is not a hypothetical about a rare device: it is what happens in every
  /// widget test, which is how it was found. `flutter test` had never been run
  /// on this app, so an eight-phase-old boot hang was sitting behind a red suite
  /// nobody looked at.
  ///
  /// `LocaleController._restore()` already guarded its read of the same store
  /// and says so in a comment. This is that reasoning applied to the one caller
  /// where the consequence is fatal rather than cosmetic.
  ///
  /// Conflating "no token" with "storage broken" is deliberate: the app's
  /// response to both is identical — treat the user as signed out and let them
  /// sign in again — and a `hydrate()` that has to distinguish them would have
  /// two paths where one is right.
  Future<String?> getRefreshToken() async {
    try {
      return await _storage.read(key: _refreshKey);
    } catch (_) {
      return null;
    }
  }

  Future<bool> _tryRefresh() async {
    final rt = await getRefreshToken();
    if (rt == null) return false;
    try {
      final r = await _dio.post<Map<String, dynamic>>('/auth/refresh',
          data: {'refreshToken': rt}, options: Options(extra: {'auth': false}));
      _accessToken = r.data!['accessToken'] as String;
      await setRefreshToken(r.data!['refreshToken'] as String);
      return true;
    } catch (_) {
      return false;
    }
  }

  Future<Map<String, dynamic>> post(String path,
      {Object? body, bool auth = true, Map<String, String>? headers}) async {
    final r = await _dio.post<dynamic>(path,
        data: body, options: Options(extra: {'auth': auth}, headers: headers));
    return _asMap(r.data);
  }

  Future<Map<String, dynamic>> get(String path, {bool auth = true}) async {
    final r = await _dio.get<dynamic>(path, options: Options(extra: {'auth': auth}));
    return _asMap(r.data);
  }

  Future<Map<String, dynamic>> put(String path, {Object? body, bool auth = true}) async {
    final r = await _dio.put<dynamic>(path, data: body, options: Options(extra: {'auth': auth}));
    return _asMap(r.data);
  }

  Future<Map<String, dynamic>> patch(String path, {Object? body, bool auth = true}) async {
    final r = await _dio.patch<dynamic>(path, data: body, options: Options(extra: {'auth': auth}));
    return _asMap(r.data);
  }

  Future<void> del(String path, {bool auth = true}) async {
    await _dio.delete<dynamic>(path, options: Options(extra: {'auth': auth}));
  }

  Map<String, dynamic> _asMap(dynamic d) => d is Map<String, dynamic> ? d : {'data': d};
}

/// Extracts a friendly message from the uniform error envelope.
String apiErrorMessage(Object e) {
  if (e is DioException) {
    final data = e.response?.data;
    if (data is Map && data['error'] is Map) {
      return (data['error']['message'] as String?) ?? translate(activeLocale, 'mp.err.request');
    }
    if (e.type == DioExceptionType.connectionError) return translate(activeLocale, 'mp.err.offline');
  }
  return translate(activeLocale, 'mp.err.generic');
}
