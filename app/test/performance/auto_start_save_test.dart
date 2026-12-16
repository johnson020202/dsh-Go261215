import 'dart:async';

import 'package:dsh_app/performance/performance_state.dart';
import 'package:dsh_app/state/settings_state.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:shared_preferences_platform_interface/shared_preferences_platform_interface.dart';

import 'support.dart';

const _key = 'flutter.auto_start_local';

class _Store extends InMemorySharedPreferencesStore {
  _Store() : super.empty();

  final started = Completer<void>();
  final first = Completer<bool>();
  final writes = <Object>[];
  final other = Completer<void>();
  bool offline = false;

  @override
  Future<Map<String, Object>> getAll() {
    if (offline) throw StateError('read failed');
    return super.getAll();
  }

  @override
  Future<bool> remove(String key) {
    if (offline) throw StateError('remove failed');
    return super.remove(key);
  }

  Future<bool> seed(bool value) => super.setValue('Bool', _key, value);

  @override
  Future<bool> setValue(String type, String key, Object value) async {
    if (key == 'flutter.chat_suggestions') await other.future;
    if (key == _key) {
      writes.add(value);
      if (writes.length == 1) {
        started.complete();
        if (!await first.future) return false;
      }
    }
    return super.setValue(type, key, value);
  }
}

void main() {
  late _Store store;
  late ProviderContainer container;
  late SettingsController settings;

  setUp(() async {
    final previous = SharedPreferencesStorePlatform.instance;
    SharedPreferences.resetStatic();
    store = _Store();
    SharedPreferencesStorePlatform.instance = store;
    final channel = FakePerformanceChannel(Future.value(snapshot(DeviceTier.low)));
    container = ProviderContainer(overrides: [performanceChannelProvider.overrideWithValue(channel)]);
    addTearDown(() async {
      container.dispose();
      await channel.events.close();
      SharedPreferences.resetStatic();
      SharedPreferencesStorePlatform.instance = previous;
    });
    settings = container.read(settingsProvider.notifier);
    await settings.reloadCredentials();
    expect(container.read(settingsProvider).autoStartLocal, isFalse);
  });

  for (final throws in [false, true]) {
    test('auto-start ${throws ? "exception" : "rejection"} preserves implicit default and permits retry', () async {
      final result = expectLater(settings.setAutoStartLocal(true), throwsStateError);
      await store.started.future;
      if (throws) {
        store.first.completeError(StateError('write failed'));
      } else {
        store.first.complete(false);
      }
      await result;
      final current = container.read(settingsProvider);
      expect(current.autoStartLocal, isFalse);
      expect(current.autoStartLocalExplicit, isFalse);
      expect((await store.getAll()).containsKey(_key), isFalse);
      container.invalidate(settingsProvider);
      settings = container.read(settingsProvider.notifier);
      await settings.reloadCredentials();
      expect(container.read(settingsProvider).autoStartLocalExplicit, isFalse);
      await settings.setAutoStartLocal(true);
      expect(container.read(settingsProvider).autoStartLocalExplicit, isTrue);
      expect(container.read(settingsProvider).autoStartLocal, isTrue);
      expect((await store.getAll())[_key], isTrue);
    });
  }

  test('a rejected auto-start write leaves a concurrent preference cached', () async {
    final prefs = await SharedPreferences.getInstance();
    final other = prefs.setBool('chat_suggestions', false);
    expect(prefs.getBool('chat_suggestions'), isFalse);
    final result = expectLater(settings.setAutoStartLocal(true), throwsStateError);
    await store.started.future;
    store.first.complete(false);
    await result;
    store.other.complete();
    expect(await other, isTrue);
    expect((await store.getAll())['flutter.chat_suggestions'], isFalse);
    expect(prefs.getBool('chat_suggestions'), isFalse);
    expect(prefs.containsKey('auto_start_local'), isFalse);
  });

  test('storage outage preserves the original error and permits retry', () async {
    final error = StateError('write failed');
    final result = expectLater(settings.setAutoStartLocal(true), throwsA(same(error)));
    await store.started.future;
    store.offline = true;
    store.first.completeError(error);
    await result;
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.containsKey('auto_start_local'), isFalse);
    store.offline = false;
    await settings.setAutoStartLocal(true);
    expect((await store.getAll())[_key], isTrue);
  });

  test('a failed change preserves an explicit choice over the device default', () async {
    await store.seed(true);
    final prefs = await SharedPreferences.getInstance();
    await prefs.reload();
    container.invalidate(settingsProvider);
    settings = container.read(settingsProvider.notifier);
    await settings.reloadCredentials();
    expect(container.read(settingsProvider).autoStartLocal, isTrue);
    final result = expectLater(settings.setAutoStartLocal(false), throwsStateError);
    await store.started.future;
    store.first.complete(false);
    await result;
    expect(container.read(settingsProvider).autoStartLocal, isTrue);
    expect(container.read(settingsProvider).autoStartLocalExplicit, isTrue);
    expect(prefs.getBool('auto_start_local'), isTrue);
    expect((await store.getAll())[_key], isTrue);
  });

  test('an earlier delayed auto-start write cannot overwrite a later choice', () async {
    final first = settings.setAutoStartLocal(true);
    await store.started.future;
    final second = settings.setAutoStartLocal(false);
    await Future<void>.delayed(Duration.zero);
    store.first.complete(true);
    await Future.wait([first, second]);
    expect(store.writes, [true, false]);
    expect((await store.getAll())[_key], isFalse);
    expect(container.read(settingsProvider).autoStartLocal, isFalse);
    expect(container.read(settingsProvider).autoStartLocalExplicit, isTrue);
  });
}
