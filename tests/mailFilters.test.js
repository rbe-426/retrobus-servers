import assert from 'node:assert/strict';
import test from 'node:test';
import { findMatchingMailUids, hasMailAttachments } from '../src/services/mailFilters.js';

test('unread and starred filters combine with the server text search', async () => {
  for (const [filter, flag] of [['unread', { seen: false }], ['starred', { flagged: true }]]) {
    const client = {
      search: async (criteria, options) => {
        assert.deepEqual(criteria, {
          or: [{ subject: 'devis' }, { from: 'devis' }, { to: 'devis' }, { body: 'devis' }],
          ...flag
        });
        assert.deepEqual(options, { uid: true });
        return [2, 9, 4];
      }
    };
    assert.deepEqual(await findMatchingMailUids(client, 'devis', filter), [9, 4, 2]);
  }
});

test('attachments are found in nested MIME structures, not ordinary inline text', () => {
  assert.equal(hasMailAttachments({ childNodes: [{ childNodes: [{ disposition: 'attachment' }] }] }), true);
  assert.equal(hasMailAttachments({ disposition: 'inline', dispositionParameters: { filename: 'plan.pdf' } }), true);
  assert.equal(hasMailAttachments({ childNodes: [{ type: 'text/plain' }, { disposition: 'inline' }] }), false);
});

test('attachment filtering scans metadata beyond the first page in bounded batches', async () => {
  const batches = [];
  const client = {
    search: async () => Array.from({ length: 205 }, (_, i) => i + 1),
    fetch: async function* (range, fields, options) {
      batches.push(range.split(',').length);
      assert.deepEqual(fields, { uid: true, bodyStructure: true });
      assert.deepEqual(options, { uid: true });
      for (const uid of range.split(',').map(Number)) {
        yield { uid, bodyStructure: { disposition: uid === 3 || uid === 205 ? 'attachment' : 'inline' } };
      }
    }
  };
  assert.deepEqual(await findMatchingMailUids(client, '', 'attachments'), [205, 3]);
  assert.deepEqual(batches, [200, 5]);
});

test('empty matches do not fetch an invalid IMAP range', async () => {
  const client = {
    search: async () => false,
    fetch: () => assert.fail('No fetch expected')
  };
  assert.deepEqual(await findMatchingMailUids(client, '', 'attachments'), []);
});
