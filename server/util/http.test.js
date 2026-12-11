// Query strings as the browser builds them (URLSearchParams: a space is `+`) must arrive as typed. The old
// hand-rolled parser left `+` in place, so a two-word search became one adjacent phrase and paths with spaces
// missed (clawchats known-gaps/connector-query-plus.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseRequestUrl } from './http.js';
import { toFtsQuery } from '../search/store.js';

const viaBrowser = (path, params) => `${path}?${new URLSearchParams(params)}`;

test('URLSearchParams-built values arrive as typed', () => {
  for (const params of [
    { q: 'DELTAQ ECHOQ', limit: '50' },
    { q: '"exact phrase" other', role: 'assistant' },
    { q: '#laser-show deploy notes' },
    { path: 'notes/My Plan.md', stat: '1', hints: 'a b\nc d' },
    { path: 'dir with space/x.md', dir: 'Other Folder', name: 'New Name (1).md' },
    { q: 'a=b c' },
    { q: 'C++ tips & tricks' },
    { q: '100% sure' },
  ]) {
    const { urlPath, query } = parseRequestUrl(viaBrowser('/api/search', params));
    assert.equal(urlPath, '/api/search');
    assert.deepEqual(query, params);
  }
});

test('encodeURIComponent-built values (the other call sites) are unchanged', () => {
  const v = 'My Plan+v2.md';
  assert.deepEqual(parseRequestUrl(`/api/workspace/file?path=${encodeURIComponent(v)}`).query, { path: v });
});

test('a stray % or a bare key does not throw; repeated key keeps the last value; no query → {}', () => {
  assert.deepEqual(parseRequestUrl('/api/search?q=100%&x').query, { q: '100%', x: '' });
  assert.deepEqual(parseRequestUrl('/api/search?q=a&q=b').query, { q: 'b' });
  assert.deepEqual(parseRequestUrl('/api/health'), { urlPath: '/api/health', query: {} });
  assert.deepEqual(parseRequestUrl(undefined), { urlPath: '/', query: {} });
});

test('the path stays as sent (route matching and matchRoute decode it themselves)', () => {
  assert.equal(parseRequestUrl('/api/threads/a%2Fb?x=1').urlPath, '/api/threads/a%2Fb');
});

test('two words typed apart become two AND terms, not one phrase', () => {
  const { query } = parseRequestUrl(viaBrowser('/api/search', { q: 'DELTAQ ECHOQ' }));
  assert.equal(toFtsQuery(query.q), '"DELTAQ"* AND "ECHOQ"*');
  assert.equal(toFtsQuery(parseRequestUrl(viaBrowser('/api/search', { q: '"exact phrase" other' })).query.q), '"exact phrase" AND "other"*');
});

test('route() reads its query with parseRequestUrl', () => {
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  assert.match(src, /const \{ urlPath, query \} = parseRequestUrl\(req\.url\);/);
  assert.doesNotMatch(src, /queryString\.split\('&'\)/);
});
