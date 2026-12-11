import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'api_client.dart';
import 'providers.dart';

/// Wallet + FX data access for the Money Core screens.
class WalletInfo {
  WalletInfo({
    required this.asset,
    required this.name,
    required this.symbol,
    required this.type,
    required this.scale,
    required this.available,
    required this.held,
    required this.pending,
    required this.isPrimary,
    required this.status,
  });
  final String asset, name, symbol, type;
  final int scale;
  final String available, held, pending;
  final bool isPrimary;

  /// 'open' or 'closed'. Closed wallets stay in the list so they can be reopened.
  final String status;

  factory WalletInfo.fromJson(Map<String, dynamic> j) => WalletInfo(
        asset: j['asset'] as String,
        name: j['name'] as String? ?? '',
        symbol: j['symbol'] as String? ?? '',
        type: j['type'] as String? ?? 'fiat',
        scale: (j['scale'] as num?)?.toInt() ?? 2,
        available: j['available'] as String? ?? '0',
        held: j['held'] as String? ?? '0',
        pending: j['pending'] as String? ?? '0',
        isPrimary: j['isPrimary'] as bool? ?? false,
        status: j['status'] as String? ?? 'open',
      );
}

class WalletsState {
  const WalletsState({this.wallets = const [], this.netWorthUsd, this.error});
  final List<WalletInfo> wallets;
  final double? netWorthUsd;
  final String? error;
}

class MoneyRepo {
  MoneyRepo(this._api);
  final ApiClient _api;

  Future<WalletsState> load() async {
    try {
      final w = await _api.get('/wallets');
      final wallets = ((w['data'] as List?) ?? [])
          .map((e) => WalletInfo.fromJson(Map<String, dynamic>.from(e as Map)))
          .toList();
      final nonUsd = wallets.map((x) => x.asset).where((a) => a != 'USD').toSet();
      final rates = <String, double>{'USD': 1};
      if (nonUsd.isNotEmpty) {
        final pairs = nonUsd.map((a) => '$a-USD').join(',');
        final r = await _api.get('/fx/rates?pairs=$pairs');
        for (final row in (r['data'] as List? ?? [])) {
          final m = Map<String, dynamic>.from(row as Map);
          rates[m['from'] as String] = double.tryParse(m['rate'] as String? ?? '') ?? 0;
        }
      }
      double total = 0;
      for (final x in wallets) {
        final rate = rates[x.asset] ?? 0;
        total += ((double.tryParse(x.available) ?? 0) +
                (double.tryParse(x.held) ?? 0) +
                (double.tryParse(x.pending) ?? 0)) *
            rate;
      }
      return WalletsState(wallets: wallets, netWorthUsd: total);
    } catch (e) {
      return WalletsState(error: apiErrorMessage(e));
    }
  }
}

final moneyRepoProvider = Provider<MoneyRepo>((ref) => MoneyRepo(ref.read(apiClientProvider)));

/// Auto-refreshing wallets snapshot (invalidate to reload).
final walletsProvider = FutureProvider<WalletsState>((ref) => ref.read(moneyRepoProvider).load());
