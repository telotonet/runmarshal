import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rank, brief, type Entry } from '../src/context.ts';

const e = (id: string, over: Partial<Entry> = {}): Entry => ({
  id, kind: 'note', name: '', aliases: [], fields: {}, updated: 0, ...over,
});
const ids = (r: Entry[]): string[] => r.map((x) => x.id);

test('empty query: recent first, limit honored', () => {
  const rows = [e('a', { updated: 1 }), e('b', { updated: 3 }), e('c', { updated: 2 })];
  assert.deepEqual(ids(rank(rows, '', 10)), ['b', 'c', 'a']);
  assert.deepEqual(ids(rank(rows, '   ', 2)), ['b', 'c']);
});

test('no matches: empty', () => {
  assert.deepEqual(rank([e('a', { name: 'alpha' })], 'zzzzqqq', 5), []);
  assert.deepEqual(rank([e('a', { name: 'alpha' })], 'alpha', 0), []);
});

test('accents and ё normalized, case ignored', () => {
  const rows = [e('a', { name: 'Ёлка' }), e('b', { name: 'Café au lait' })];
  assert.deepEqual(ids(rank(rows, 'елка', 5)), ['a']);
  assert.deepEqual(ids(rank(rows, 'CAFE', 5)), ['b']);
});

test('exact alias beats name beats field', () => {
  const rows = [
    e('fld', { name: 'other', fields: { body: 'alpha' } }),
    e('nm', { name: 'alpha' }),
    e('als', { name: 'beta', aliases: ['alpha'] }),
  ];
  assert.deepEqual(ids(rank(rows, 'alpha', 5)), ['als', 'nm', 'fld']);
});

test('phrase beats scattered name/field hits', () => {
  const rows = [
    e('scatter', { name: 'blue', fields: { note: 'widget' } }),
    e('phrase', { name: 'the blue widget shop' }),
  ];
  assert.deepEqual(ids(rank(rows, 'blue widget', 5)), ['phrase', 'scatter']);
});

test('multi-keyword coverage across RU/EN, partial excluded', () => {
  const rows = [
    e('ok', { name: 'Russian keyboard русский раскладка', fields: { lang: 'english' } }),
    e('partial', { name: 'english only' }),
  ];
  assert.deepEqual(ids(rank(rows, 'english русский', 5)), ['ok']);
});

test('stem matching handles inflection', () => {
  const rows = [e('a', { name: 'собаки в парке' }), e('b', { name: 'cats and dogs' })];
  assert.deepEqual(ids(rank(rows, 'собака', 5)), ['a']);
  assert.deepEqual(ids(rank(rows, 'dog', 5)), ['b']);
});

test('recent first tiebreak within tier', () => {
  const rows = [
    e('old', { name: 'alpha', updated: 1 }),
    e('new', { name: 'alpha', updated: 9 }),
  ];
  assert.deepEqual(ids(rank(rows, 'alpha', 5)), ['new', 'old']);
});

test('brief: ids, names, kind, fields within budget', () => {
  const rows = [
    e('id1', { kind: 'person', name: 'Ann', fields: { city: 'Rome' } }),
    e('id2', { kind: 'note', name: 'Bo', fields: { topic: 'nuts and bolts' } }),
    e('id3', { kind: 'note', name: 'Cy' }),
  ];
  const full = brief(rows, 10_000);
  assert.match(full, /id1 \[person\] Ann \{city=Rome\}/);
  assert.match(full, /id3 \[note\] Cy$/);
  const lines = full.split('\n');
  assert.equal(lines.length, 3);
  const tight = brief(rows, lines[0].length);
  assert.deepEqual(tight.split('\n').length, 1);
  assert.ok(brief(rows, 5).length <= 5);
  assert.equal(brief(rows, 0), '');
});

test('brief: untrusted control chars neutralized, no injected newlines', () => {
  const rows = [e('x\n1', { name: 'a\u0000b\u202ec', fields: { 'k\n': 'v\r' } })];
  const out = brief(rows, 1000);
  assert.equal(out.split('\n').length, 1);
  assert.ok(!/[\u0000-\u001f\u007f\u202e]/.test(out));
});
