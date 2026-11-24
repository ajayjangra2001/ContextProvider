import { describe, expect, it } from 'vitest';
import { IntentClassifier } from '../../src/retrieval/intent-classifier';

describe('IntentClassifier', () => {
  const classifier = new IntentClassifier();
  it.each([
    ['Explain the architecture and execution flow.', 'understand_project'],
    ['Plan a feature to add import aliases.', 'plan_feature'],
    ['Implement a feature for workspace search.', 'implement_feature'],
    ['This crashes with a TypeError stack trace.', 'diagnose_bug'],
    ['Refactor the shared parser.', 'refactor'],
    ['Write tests for cancellation.', 'write_tests'],
    ['Review this change and find risks.', 'review_change'],
    ['What is the meaning of this term?', 'general_question']
  ] as const)('classifies %s', (request, expected) => { expect(classifier.classify(request)).toBe(expected); });
  it('uses error and active-file metadata as local classification signals', () => {
    expect(classifier.classify({ request: 'Please help', errorLog: 'Unhandled exception at main.ts:4' })).toBe('diagnose_bug');
    expect(classifier.classify({ request: 'Add a test case', activeFilePath: 'src/foo.test.ts', selectionText: 'it(...)' })).toBe('write_tests');
    expect(classifier.classifyDetailed('Why does this fail?').confidence).toBeGreaterThan(0.5);
  });
});
