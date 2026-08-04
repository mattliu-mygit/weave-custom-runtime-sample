import {randomUUID} from 'node:crypto';

export const CONVERSATION_HEADER = 'x-weave-conversation-id';
export const MAX_CONVERSATION_ID_LENGTH = 256;

function invalidConversationId() {
  throw new Error('Invalid X-Weave-Conversation-Id header');
}

function encodeConversationId(conversationId) {
  try {
    return encodeURIComponent(conversationId);
  } catch {
    invalidConversationId();
  }
}

function validateConversationId(conversationId) {
  if (
    typeof conversationId !== 'string' ||
    conversationId.trim() === '' ||
    conversationId.length > MAX_CONVERSATION_ID_LENGTH ||
    /\p{Cc}/u.test(conversationId)
  ) {
    invalidConversationId();
  }

  const encodedConversationId = encodeConversationId(conversationId);
  if (encodedConversationId.length > MAX_CONVERSATION_ID_LENGTH) {
    invalidConversationId();
  }
  return encodedConversationId;
}

export function resolveConversationContext(rawHeader, generateId = randomUUID) {
  if (rawHeader === undefined) {
    const conversationId = generateId();
    const encodedConversationId = validateConversationId(conversationId);
    return {conversationId, encodedConversationId, propagated: false};
  }

  if (
    Array.isArray(rawHeader) ||
    typeof rawHeader !== 'string' ||
    rawHeader.length > MAX_CONVERSATION_ID_LENGTH
  ) {
    invalidConversationId();
  }

  let conversationId;
  try {
    conversationId = decodeURIComponent(rawHeader);
  } catch {
    invalidConversationId();
  }

  const encodedConversationId = validateConversationId(conversationId);
  return {conversationId, encodedConversationId, propagated: true};
}
