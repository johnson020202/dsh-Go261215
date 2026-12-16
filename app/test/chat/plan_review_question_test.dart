import 'package:dsh_app/l10n/l10n.dart';
import 'package:dsh_app/ui/chat/widgets/question_card.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/harness.dart';

const _prompt = 'Approve this plan and leave plan mode?';
const _intent = {'kind': 'plan-review', 'approve': 'Approve'};

Future<List<QuestionAnswer>> _show(
  WidgetTester tester, {
  Locale locale = AppLocale.zhCN,
  Map<String, Object?>? intent = _intent,
}) async {
  usePhoneView(tester);
  final answers = <QuestionAnswer>[];
  final request = UserQuestionRequest(
    eventId: 'review',
    sessionId: 's1',
    questions: [
      UserQuestion(
        id: 'plan-review',
        header: 'Plan review',
        question: _prompt,
        intent: intent,
        options: const [
          QuestionOption('Approve', 'Leave plan mode; the plan is carried out from the next step.'),
          QuestionOption('Keep planning', 'Stay in plan mode; feedback goes back to the model.'),
        ],
      ),
    ],
  );
  await tester.pumpWidget(
    testApp(
      Builder(
        builder: (context) => Localizations.override(
          context: context,
          locale: locale,
          delegates: const [L10n.delegate],
          child: Scaffold(
            body: SingleChildScrollView(
              child: QuestionCard(request: request, onAnswer: (_, value) async => answers.addAll(value)),
            ),
          ),
        ),
      ),
    ),
  );
  await pumpFrames(tester);
  return answers;
}

void main() {
  setUpAll(loadTestFonts);

  for (final (label, wire) in [('同意执行', 'Approve'), ('继续规划', 'Keep planning')]) {
    testWidgets('Chinese plan review displays $label but returns $wire', (tester) async {
      final answers = await _show(tester);
      expect(find.text('计划评审'), findsOneWidget);
      expect(find.text('批准此计划并退出计划模式吗？'), findsOneWidget);
      expect(find.text('退出计划模式，从下一步开始执行计划。'), findsOneWidget);
      expect(find.text('留在计划模式，将反馈发给模型。'), findsOneWidget);
      expect(find.text(wire), findsNothing);
      await tester.ensureVisible(find.text(label));
      await tester.tap(find.text(label));
      await pumpFrames(tester);
      await tester.ensureVisible(find.text('提交'));
      await tester.tap(find.text('提交'));
      await tester.pump();
      expect(answers.single.toJson(), {
        'id': 'plan-review',
        'selected': [wire],
      });
    });
  }

  testWidgets('English plan review retains the engine wording', (tester) async {
    await _show(tester, locale: AppLocale.en);
    expect(find.text(_prompt), findsOneWidget);
    expect(find.text('Approve'), findsOneWidget);
    expect(find.text('Keep planning'), findsOneWidget);
  });

  testWidgets('ordinary questions with the same labels stay untouched', (tester) async {
    await _show(tester, intent: null);
    expect(find.text(_prompt), findsOneWidget);
    expect(find.text('Approve'), findsOneWidget);
    expect(find.text('Keep planning'), findsOneWidget);
  });
}
