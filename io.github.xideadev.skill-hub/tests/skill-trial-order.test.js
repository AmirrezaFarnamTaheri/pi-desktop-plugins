'use strict';

/**
 * Two ordering/discriminator defects in `skill_trial`.
 *
 * 1. A perfect description match lost to any distractor whose *name* matched:
 *    RRF is position-based, so "description rank 0" and "name rank 0" fuse to the
 *    same score and the tie broke in favour of the distractor (the skill under
 *    test is `~under-test`, which sorts last). Every trial therefore reported
 *    "identical behaviour" and drifted to Inconclusive.
 * 2. The hard gates ran before the "fewer than 2 usable queries" guard, so a
 *    one-query accident could hard-Reject a proposal and spend a ledger strike.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const trial = require('../src/skill-trial.js');

const PHRASE = 'optimise a skill description trigger rate';
const TRIGGER_QUERIES = [
  'optimise a skill description trigger rate',
  'optimise the trigger rate of a skill description',
  'skill description trigger rate optimise',
  'how do i optimise a skill description trigger rate',
].map((text) => ({ text, expect: 'trigger' }));

const OFF_TOPIC_QUERIES = [
  'rewrite the marketing copy paragraph',
  'summarise the quarterly budget spreadsheet',
  'rename the css variables for the header',
  'translate the release notes into french',
].map((text) => ({ text, expect: 'no-trigger' }));

test('a candidate that matches every query term beats a distractor that matches one name token', () => {
  const result = trial.runTrial({
    queries: [...TRIGGER_QUERIES, ...OFF_TOPIC_QUERIES],
    incumbent: 'General purpose helper for project chores.',
    candidate: PHRASE,
  });

  assert.equal(
    result.overall.groups.trigger.candidateRate,
    1,
    `the candidate description was never selected (rate ${result.overall.groups.trigger.candidateRate}); a distractor name match won the tie`,
  );
  assert.equal(result.overall.groups.trigger.incumbentRate, 0);
  assert.equal(result.overall.groups.noTrigger.candidateRate, 0, 'the candidate invents false triggers');
  assert.equal(result.verdict, 'Accept', result.reason);
});

test('a one-query dataset is Inconclusive, never a hard Reject, and costs no ledger strike', () => {
  const ledger = trial.createLedger({ strikesBeforeCooling: 1 });
  const options = {
    ledger,
    now: 1000,
    skillId: 'candidate-skill',
    skillName: 'candidate-skill',
  };

  const result = trial.runTrial({
    queries: [{ text: 'frobnicate zzzqqq', expect: 'no-trigger' }],
    incumbent: 'Nothing matches this.',
    candidate: 'frobnicate zzzqqq',
    options,
  });

  assert.equal(result.verdict, 'Inconclusive', `a 1-query dataset produced ${result.verdict} via ${result.gate}`);
  assert.equal(result.gate, null, 'a gate fired on a dataset too small to compare');
  assert.deepEqual(result.gates, []);
  assert.match(result.reason, /at least 2|only 1 usable query/);
  assert.equal(result.cooled, false);
  assert.equal(
    ledger.status(trial.descriptionShape('candidate-skill', 'frobnicate zzzqqq'), 1000).strikes,
    0,
    'an unusable dataset recorded a rejection strike',
  );
});
