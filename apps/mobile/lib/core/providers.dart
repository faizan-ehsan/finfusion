import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'api_client.dart';

final apiClientProvider = Provider<ApiClient>((ref) => ApiClient());

final themeModeProvider = StateProvider<ThemeMode>((ref) => ThemeMode.system);

class AuthState {
  const AuthState({this.authenticated = false, this.userId, this.hydrated = false});
  final bool authenticated;
  final String? userId;
  final bool hydrated;

  AuthState copyWith({bool? authenticated, String? userId, bool? hydrated}) => AuthState(
        authenticated: authenticated ?? this.authenticated,
        userId: userId ?? this.userId,
        hydrated: hydrated ?? this.hydrated,
      );
}

class AuthController extends StateNotifier<AuthState> {
  AuthController(this._api) : super(const AuthState());
  final ApiClient _api;

  String? _decodeSub(String jwt) {
    try {
      final parts = jwt.split('.');
      final payload = utf8.decode(base64Url.decode(base64Url.normalize(parts[1])));
      return (jsonDecode(payload) as Map<String, dynamic>)['sub'] as String?;
    } catch (_) {
      return null;
    }
  }

  Future<void> setSession(String? userId, Map<String, dynamic> tokens) async {
    _api.setAccessToken(tokens['accessToken'] as String);
    await _api.setRefreshToken(tokens['refreshToken'] as String);
    state = state.copyWith(
      authenticated: true,
      userId: userId ?? _decodeSub(tokens['accessToken'] as String),
    );
  }

  Future<void> hydrate() async {
    final rt = await _api.getRefreshToken();
    if (rt == null) {
      state = state.copyWith(hydrated: true);
      return;
    }
    try {
      final t = await _api.post('/auth/refresh', body: {'refreshToken': rt}, auth: false);
      _api.setAccessToken(t['accessToken'] as String);
      await _api.setRefreshToken(t['refreshToken'] as String);
      state = state.copyWith(authenticated: true, userId: _decodeSub(t['accessToken'] as String), hydrated: true);
    } catch (_) {
      await _api.setRefreshToken(null);
      state = state.copyWith(authenticated: false, hydrated: true);
    }
  }

  /// Marks the session resolved for the preview build, with no tokens involved.
  ///
  /// Used only by `lib/preview/preview_main.dart`, whose fake client never
  /// checks an authorization header. It exists so the preview satisfies the
  /// router guard the same way the real app does — the guard runs, sees a
  /// hydrated authenticated state, and lets the route through — rather than the
  /// preview switching the guard off and thereby not testing it.
  ///
  /// Safe in the shipped app because it grants nothing: no token is set, so
  /// every request the real `ApiClient` makes still goes out unauthenticated and
  /// is refused by the server. Authority lives in the token, not in this flag.
  void previewSession(String userId) {
    state = state.copyWith(authenticated: true, userId: userId, hydrated: true);
  }

  Future<void> logout() async {
    try {
      await _api.post('/auth/logout', body: {'refreshToken': await _api.getRefreshToken()});
    } catch (_) {}
    _api.setAccessToken(null);
    await _api.setRefreshToken(null);
    state = const AuthState(hydrated: true);
  }
}

final authControllerProvider =
    StateNotifierProvider<AuthController, AuthState>((ref) => AuthController(ref.read(apiClientProvider)));

// Language preference moved to core/locale_provider.dart, where it persists the
// choice and drives Directionality for RTL (M02 §2).

/// Shared state for the multi-screen KYC flow (document → liveness → review).
class KycFlow {
  const KycFlow({this.caseId, this.docOk = false, this.liveOk = false});
  final String? caseId;
  final bool docOk;
  final bool liveOk;

  KycFlow copyWith({String? caseId, bool? docOk, bool? liveOk}) => KycFlow(
        caseId: caseId ?? this.caseId,
        docOk: docOk ?? this.docOk,
        liveOk: liveOk ?? this.liveOk,
      );
}

final kycFlowProvider = StateProvider<KycFlow>((ref) => const KycFlow());
