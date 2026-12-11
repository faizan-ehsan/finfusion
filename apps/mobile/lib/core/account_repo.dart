import 'dart:convert';
import 'dart:math';

import 'package:dio/dio.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import 'api_client.dart';
import 'providers.dart';

/// The account's own API on the phone (M01): sign-in with the second step,
/// two-step and recovery codes, passkeys, the anti-phishing code, devices and
/// sessions, notification preferences, verification, and business profiles.
///
/// One repository rather than calls scattered through screens, so a change to
/// a wire shape is one edit — the same reason `m04_repo.dart` exists.
class AccountRepo {
  AccountRepo(this._api);
  final ApiClient _api;
  static const _storage = FlutterSecureStorage();
  static String? _deviceId;

  /// A stable id for this install, sent with every sign-in so "remember this
  /// phone" and the known-devices list have something to key on. Kept in
  /// secure storage; a storage failure gives a per-launch id rather than none.
  Future<String> deviceId() async {
    if (_deviceId != null) return _deviceId!;
    try {
      final existing = await _storage.read(key: 'ff_device');
      if (existing != null) return _deviceId = existing;
      final fresh = _randomId();
      await _storage.write(key: 'ff_device', value: fresh);
      return _deviceId = fresh;
    } catch (_) {
      return _deviceId = _randomId();
    }
  }

  static String _randomId() {
    final r = Random.secure();
    return List.generate(16, (_) => r.nextInt(256).toRadixString(16).padLeft(2, '0')).join();
  }

  /// `+923001234567` is a phone; anything with an `@` is an email.
  static Map<String, String> identifier(String raw) {
    final v = raw.trim();
    if (!v.contains('@') && RegExp(r'^\+?[0-9][0-9 ()-]{6,}$').hasMatch(v)) {
      return {'phone': '+${v.replaceAll(RegExp(r'[^0-9]'), '')}'};
    }
    return {'email': v.toLowerCase()};
  }

  /// Either a token pair, or `{mfaRequired, mfaToken, methods}` when the
  /// account has two-step sign-in on (Phase 0–7 audit).
  Future<Map<String, dynamic>> login(String id, String password) async =>
      _api.post('/auth/login', body: {...identifier(id), 'password': password, 'deviceFingerprint': await deviceId()}, auth: false);

  Future<Map<String, dynamic>> completeMfa({
    required String mfaToken,
    String? code,
    String? recoveryCode,
    required bool rememberDevice,
  }) =>
      _api.post('/auth/login/mfa', body: {
        'mfaToken': mfaToken,
        if (code != null) 'code': code,
        if (recoveryCode != null) 'recoveryCode': recoveryCode,
        'rememberDevice': rememberDevice,
      }, auth: false);

  Future<void> changePassword(String current, String next) =>
      _api.post('/auth/change-password', body: {'currentPassword': current, 'newPassword': next});

  Future<Map<String, dynamic>> totpStatus() => _api.get('/mfa/totp/recovery-codes');
  Future<Map<String, dynamic>> totpSetup() => _api.post('/mfa/totp/setup', body: {});
  Future<List<String>> totpConfirm(String code) async {
    final r = await _api.post('/mfa/totp/confirm', body: {'token': code});
    return ((r['recoveryCodes'] as List?) ?? []).cast<String>();
  }

  Future<void> totpDisable() => _api.post('/mfa/totp/disable', body: {});
  Future<List<String>> regenerateRecovery() async {
    final r = await _api.post('/mfa/totp/recovery-codes', body: {});
    return ((r['recoveryCodes'] as List?) ?? []).cast<String>();
  }

  Future<List<Map<String, dynamic>>> passkeys() async => _list(await _api.get('/passkeys'));
  Future<void> removePasskey(String id) => _api.del('/passkeys/$id');

  Future<String?> antiPhishing() async => (await _api.get('/security/anti-phishing'))['code'] as String?;
  Future<void> setAntiPhishing(String code) => _api.put('/security/anti-phishing', body: {'code': code});

  Future<List<Map<String, dynamic>>> activity({int limit = 20}) async =>
      _list(await _api.get('/auth/security/activity?limit=$limit'));

  Future<List<Map<String, dynamic>>> sessions() async => _list(await _api.get('/auth/sessions'));
  Future<void> revokeSession(String id) => _api.del('/auth/sessions/$id');
  Future<List<Map<String, dynamic>>> devices() async => _list(await _api.get('/devices'));
  Future<void> trustDevice(String id, bool trusted) => _api.patch('/devices/$id/trust', body: {'trusted': trusted});
  Future<void> removeDevice(String id) => _api.del('/devices/$id');

  Future<List<Map<String, dynamic>>> preferences() async => _list(await _api.get('/notifications/preferences'));
  Future<void> setPreference(String category, Map<String, bool> channels) =>
      _api.put('/notifications/preferences', body: {'category': category, ...channels});
  Future<Map<String, dynamic>> notifySettings() => _api.get('/notifications/settings');
  Future<Map<String, dynamic>> setNotifySettings(Map<String, Object?> body) => _api.put('/notifications/settings', body: body);

  Future<List<Map<String, dynamic>>> tiers() async => _list(await _api.get('/kyc/tiers', auth: false));
  Future<List<Map<String, dynamic>>> kycCases() async => _list(await _api.get('/kyc/cases'));

  Future<Map<String, dynamic>> profiles() => _api.get('/profile');
  Future<void> updateProfile(String id, Map<String, Object?> patch) => _api.patch('/profile/$id', body: patch);
  Future<Map<String, dynamic>> createBusiness(String name, String? legal) =>
      _api.post('/profile/business', body: {'displayName': name, if (legal != null && legal.isNotEmpty) 'legalName': legal});
  Future<List<Map<String, dynamic>>> members(String profileId) async => _list(await _api.get('/profile/$profileId/members'));
  Future<List<Map<String, dynamic>>> addMember(String profileId, String handle, String role) async {
    final who = await _api.get('/profile/resolve?handle=${Uri.encodeQueryComponent(handle.trim())}');
    return _list(await _api.post('/profile/$profileId/members', body: {'memberUserId': who['userId'], 'role': role}));
  }

  static List<Map<String, dynamic>> _list(Map<String, dynamic> r) =>
      ((r['data'] as List?) ?? []).map((e) => Map<String, dynamic>.from(e as Map)).toList();
}

final accountRepoProvider = Provider<AccountRepo>((ref) => AccountRepo(ref.read(apiClientProvider)));

/// The HTTP status of a failed call, or null for anything that is not one.
int? statusOf(Object e) => e is DioException ? e.response?.statusCode : null;

/// The service's error code (`step_up_required`, …), or null.
String? errorCodeOf(Object e) {
  if (e is! DioException) return null;
  final data = e.response?.data;
  return data is Map && data['error'] is Map ? (data['error'] as Map)['code'] as String? : null;
}

/// The access token's `sid` claim — which session is this phone's.
String? currentSessionId(ApiClient api) {
  final token = api.accessToken;
  if (token == null) return null;
  try {
    final payload = utf8.decode(base64Url.decode(base64Url.normalize(token.split('.')[1])));
    return (jsonDecode(payload) as Map<String, dynamic>)['sid'] as String?;
  } catch (_) {
    return null;
  }
}
