import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CONVERSATION_HEADER,
  MAX_CONVERSATION_ID_LENGTH,
  resolveConversationContext,
} from '../src/context.mjs';

test('exports the HTTP header name and identifier limit', () => {
  assert.equal(CONVERSATION_HEADER, 'x-weave-conversation-id');
  assert.equal(MAX_CONVERSATION_ID_LENGTH, 256);
});

test('preserves a propagated UUID conversation ID', () => {
  const conversationId = 'bc8fe977-3220-4a70-8174-04ca2f1bf588';

  assert.deepEqual(resolveConversationContext(conversationId), {
    conversationId,
    encodedConversationId: conversationId,
    propagated: true,
  });
});

test('decodes an encoded propagated conversation ID exactly once', () => {
  assert.deepEqual(resolveConversationContext('team%2Fconversation'), {
    conversationId: 'team/conversation',
    encodedConversationId: 'team%2Fconversation',
    propagated: true,
  });

  assert.deepEqual(resolveConversationContext('%252F'), {
    conversationId: '%2F',
    encodedConversationId: '%252F',
    propagated: true,
  });
});

test('generates and encodes a conversation ID for a direct request', () => {
  assert.deepEqual(resolveConversationContext(undefined, () => 'local/conversation'), {
    conversationId: 'local/conversation',
    encodedConversationId: 'local%2Fconversation',
    propagated: false,
  });
});

test('rejects empty, repeated, malformed, and Unicode control-character headers', () => {
  for (const header of ['', [], '%', '%0A', '%C2%85']) {
    assert.throws(
      () => resolveConversationContext(header),
      /X-Weave-Conversation-Id/,
    );
  }
});

test('rejects encoded and decoded identifiers longer than the limit', () => {
  assert.throws(
    () => resolveConversationContext('a'.repeat(MAX_CONVERSATION_ID_LENGTH + 1)),
    /X-Weave-Conversation-Id/,
  );
  assert.throws(
    () => resolveConversationContext('é'.repeat(129)),
    /X-Weave-Conversation-Id/,
  );
  assert.throws(
    () => resolveConversationContext('%61'.repeat(MAX_CONVERSATION_ID_LENGTH + 1)),
    /X-Weave-Conversation-Id/,
  );
});
