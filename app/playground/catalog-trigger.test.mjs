import assert from 'node:assert/strict';
import test from 'node:test';
import { backendDefaults, forkSettings, prepareSession } from './agent.mjs';
import { catalogTrigger, createCatalogDecisionLog, defaultCatalogTriggerThreshold, hasCatalogTrigger } from '../shared/catalog-trigger.mjs';

const delta = (event_id) => ({ type: catalogTrigger.event_type, event_id, delta: 'backpack' });
const decision = (source_event_id, probability) => ({
  type: 'decision.event',
  delegation_id: null,
  source_event_type: catalogTrigger.event_type,
  source_event_id,
  event: { type: 'decision.completed', decision: { answers: [{ type: 'predicate', name: 'catalog_ready', probability }] } },
});

test('the catalog observation is opt-in and independent of the agent prompt and delegation', () => {
  for (const enabled of [false, true]) {
    const settings = { backend: { ...backendDefaults, enabled } };
    const { session, editor } = prepareSession({ ...settings, catalogTrigger: true });
    assert.deepEqual(session, { ...prepareSession(settings).session, triggers: [catalogTrigger] });
    assert.equal(hasCatalogTrigger(session), true);
    assert.equal(editor.catalogTriggerThreshold, defaultCatalogTriggerThreshold);
    assert.equal(forkSettings(session, editor).catalogTrigger, true);
    assert.equal(forkSettings(session).catalogTrigger, true);
  }
  const { session, editor } = prepareSession();
  assert.equal(hasCatalogTrigger(session), false);
  assert.equal(Object.hasOwn(session, 'triggers'), false);
  assert.equal(Object.hasOwn(editor, 'catalogTriggerThreshold'), false);
  assert.equal(forkSettings(session, { version: 1, settings: { catalogTrigger: true } }).catalogTrigger, false);
  assert.throws(() => prepareSession({ catalogTrigger: 'true' }), /Invalid catalog trigger setting/);
});

test('the selected cutoff applies to the capture and forked draft', () => {
  const defaultSession = prepareSession({ catalogTrigger: true }).session;
  for (const catalogTriggerThreshold of [0, 0.57, 0.9, 1]) {
    const { session, editor } = prepareSession({ catalogTrigger: true, catalogTriggerThreshold });
    assert.deepEqual(session, defaultSession);
    assert.equal(editor.catalogTriggerThreshold, catalogTriggerThreshold);
    assert.equal(forkSettings(session, editor).catalogTriggerThreshold, catalogTriggerThreshold);
  }
  assert.equal(forkSettings(defaultSession).catalogTriggerThreshold, defaultCatalogTriggerThreshold);
  for (const catalogTriggerThreshold of [-0.01, 0.815, 1.01, '0.9', null]) {
    assert.throws(() => prepareSession({ catalogTrigger: true, catalogTriggerThreshold }), /whole percentage/);
  }
});

test('the score follows decision arrival, ignores stale answers, and rewinds before the first result', () => {
  const log = createCatalogDecisionLog(0.8);
  log.add(delta('question'), 100);
  log.add(decision('question', 0.42), 240);
  log.add(delta('detail'), 300);
  log.add(decision('detail', 0.88), 420);
  log.add(delta('question'), 450);
  log.add(decision('question', 0.12), 480);
  log.add(decision('detail', 0.12), 500);
  log.add(delta('correction'), 550);
  log.add(decision('correction', 0), 720);
  assert.equal(log.threshold, 0.8);
  assert.equal(log.endMs, 720);
  assert.deepEqual([0, 239, 240, 419, 420, 500, 720, Infinity, 300].map(time => log.at(time)),
    [undefined, undefined, 0.42, 0.42, 0.88, 0.88, 0, 0, 0.42]);
});

test('only valid catalog predicates sourced from caller audio can change the readout', () => {
  const log = createCatalogDecisionLog(null);
  log.add(delta('caller'), 100);
  log.add({ ...delta('agent'), type: 'session.output_transcript.delta' }, 110);
  log.add(decision('agent', 0.95), 150);
  log.add(decision('unknown', 0.95), 160);
  log.add({ ...decision('caller', 0.95), delegation_id: 'backend' }, 200);
  log.add({ ...decision('caller', 0.95), source_event_type: 'session.output_transcript.delta' }, 220);
  const otherQuestion = decision('caller', 0.95);
  otherQuestion.event.decision.answers[0].name = 'other';
  log.add(otherQuestion, 240);
  for (const probability of [-1, 1.01, NaN, '0.95', undefined]) log.add(decision('caller', probability), 250);
  log.add(decision('caller', 0.75), -1);
  assert.equal(log.at(Infinity), undefined);
  assert.equal(log.threshold, defaultCatalogTriggerThreshold);
  log.add(decision('caller', 0.75), 260);
  log.add(delta('newer'), 270);
  log.add(decision('newer', 0.75), 280);
  assert.equal(log.endMs, 260);
  assert.equal(log.at(280), 0.75);
  log.add(delta('without-delegation-id'), 290);
  const plainDecision = decision('without-delegation-id', 0.78);
  delete plainDecision.delegation_id;
  log.add(plainDecision, 310);
  assert.equal(log.at(310), 0.78);
});
