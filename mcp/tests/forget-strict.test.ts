/**
 * A summary of the conversation that forgot a fact does not mention it: the
 * entries of that conversation go to core marked `strict`.
 */
import { describe, expect, test } from '@jest/globals';
import {
  CONVERSATION_SLACK_S, ForgottenList, cleanNewSummary, conversationSince, mustDrop, strictSince, type GuardCore,
} from '../src/forget/guard.js';

const now = Math.floor(Date.now() / 1000);
const old = { id: 'old', text: 'a', at: now - 3 * CONVERSATION_SLACK_S };
const recent = { id: 'recent', text: 'b', at: now - 60 };

function recorder() {
  const seen: Array<Array<{ id: string; strict?: boolean }>> = [];
  const note = (entries: string) => seen.push(JSON.parse(entries));
  const core: GuardCore = {
    checkForgottenWrite: (_t, _e, entries) => { note(entries); return 'null'; },
    cleanSummary: (blob, entries) => { note(entries); return JSON.stringify({ blob, dropped: [] }); },
    rowHits: (_b, entries) => { note(entries); return false; },
  };
  const strict = () => seen.map((call) => call.filter((e) => e.strict).map((e) => e.id));
  return { core, strict };
}

describe('strict entries', () => {
  test('the real core: a sentence and a list item go with a new entry, stay with an old one', () => {
    const core = require('@totalreclaw/core') as GuardCore;
    const summary = JSON.stringify({
      id: 'new', type: 'summary', source: 'derived', created_at: new Date().toISOString(), schema_version: '1.0',
      text: 'Talk about teams. There was talk of a peanut allergy.',
      metadata: { subtype: 'session_crystal', key_outcomes: ['Note the peanut allergy', 'Chose a team name'] },
    });
    const forgot = (at: number) => [{ id: 'f', text: 'User is allergic to peanuts', at }];
    const fresh = JSON.parse(cleanNewSummary(core, summary, forgot(recent.at), now - 3600)!.blob);
    expect(fresh.text).toBe('Talk about teams.');
    expect(fresh.metadata.key_outcomes).toEqual(['Chose a team name']);
    expect(cleanNewSummary(core, summary, forgot(old.at), now - 3600)).toEqual({ blob: summary, dropped: 0 });
  });

  test('since: the first message, or the day before the last one', () => {
    expect(conversationSince([], now)).toBe(now - CONVERSATION_SLACK_S);
    expect(conversationSince([now - 10], now)).toBe(now - CONVERSATION_SLACK_S);
    expect(conversationSince([now - 5 * CONVERSATION_SLACK_S, now], now)).toBe(now - 5 * CONVERSATION_SLACK_S);
  });

  test('only what was forgotten since then is marked, and nothing is changed in place', () => {
    expect(strictSince([old, recent], now - 3600)).toEqual([old, { ...recent, strict: true }]);
    expect(recent).not.toHaveProperty('strict');
  });

  test('a new summary and the check before it is sent use them; a fact does not', () => {
    const { core, strict } = recorder();
    const since = now - 3600;
    cleanNewSummary(core, '{}', [old, recent], since);
    mustDrop(core, { text: 't', embedding: null, summaryBlob: '{}' }, [old, recent], since);
    mustDrop(core, { text: 't', embedding: null }, [old, recent], since);
    expect(strict()).toEqual([['recent'], ['recent'], ['recent'], []]);
  });

  test('without a conversation nothing is strict', () => {
    const { core, strict } = recorder();
    cleanNewSummary(core, '{}', [old, recent]);
    expect(strict()).toEqual([[]]);
  });

  test('a question about an entry makes it part of this conversation', () => {
    const list = new ForgottenList();
    list.add({ ...old });
    list.askedAbout(['old', 'not-listed']);
    expect(list.entries()).toHaveLength(1);
    expect(list.entries()[0].at).toBeGreaterThanOrEqual(now);
  });
});
