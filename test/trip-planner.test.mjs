import assert from 'node:assert/strict';
import test from 'node:test';

import {createTripPlanner} from '../src/trip-planner.mjs';

const config = {
  inferenceModel: 'openai/gpt-oss-20b',
  runtimeId: 'natural-trip-planner',
  runtimeName: 'Natural Trip Planner',
};

const request = {
  model: 'natural-trip-planner',
  messages: [
    {role: 'system', content: 'Give practical, relaxed travel advice.'},
    {
      role: 'user',
      content:
        'Plan a relaxed Saturday afternoon in Seattle for two friends. Include coffee, an indoor backup, dinner, and simple transit.',
    },
  ],
};

function completion(id, content, overrides = {}) {
  return {
    id,
    model: config.inferenceModel,
    choices: [
      {
        index: 0,
        message: {role: 'assistant', content},
        finish_reason: 'stop',
      },
    ],
    usage: {prompt_tokens: 20, completion_tokens: 10, total_tokens: 30},
    ...overrides,
  };
}

function createRecordingTelemetry() {
  const events = [];
  const records = [];
  let flushes = 0;
  let nextId = 0;

  function child(parentId, type, options) {
    const id = `${type}-${++nextId}`;
    events.push({event: 'start', id, parentId, type, options});
    return {
      id,
      startLLM(childOptions) {
        return child(id, 'llm', childOptions);
      },
      startTool(childOptions) {
        const tool = child(id, 'tool', childOptions);
        tool.result = undefined;
        return tool;
      },
      startSubagent(childOptions) {
        return child(id, 'subagent', childOptions);
      },
      record(record) {
        records.push({id, type, record});
      },
      end(endOptions) {
        events.push({
          event: 'end',
          id,
          parentId,
          type,
          result: this.result,
          endOptions,
        });
      },
    };
  }

  const telemetry = {
    runIsolated(fn) {
      return fn();
    },
    startConversation(options) {
      const conversation = child(null, 'conversation', options);
      return {
        ...conversation,
        startTurn(turnOptions) {
          return child(conversation.id, 'turn', turnOptions);
        },
      };
    },
    async flush() {
      flushes += 1;
    },
  };

  return {telemetry, events, records, get flushes() { return flushes; }};
}

test('records one natural trip-planning hierarchy under the propagated conversation', async () => {
  const recording = createRecordingTelemetry();
  const inferenceRequests = [];
  const responses = [
    completion('plan-response', 'Start with coffee, then keep the route compact.'),
    completion('research-response', 'Pioneer Square keeps dinner and transit simple.'),
    completion(
      'final-response',
      'Start at Storyville Coffee, visit the Seattle Art Museum if it rains, and finish with dinner near Pioneer Square before taking Link light rail.',
    ),
  ];
  const planner = createTripPlanner({
    config,
    telemetry: recording.telemetry,
    completeInference: async options => {
      inferenceRequests.push(options);
      return responses.shift();
    },
  });

  const result = await planner.complete(request, {
    conversationId: 'conversation-natural',
  });

  assert.equal(result.id, 'final-response');
  assert.equal(result.model, config.runtimeId);
  assert.equal(result.choices[0].message.content.includes('Storyville Coffee'), true);
  assert.equal(inferenceRequests.length, 3);
  assert.equal(inferenceRequests[1].messages.at(-1).role, 'assistant');
  assert.equal(inferenceRequests[2].messages.at(-1).role, 'assistant');

  const starts = recording.events.filter(event => event.event === 'start');
  assert.deepEqual(
    starts.map(({type, options}) => ({type, name: options?.name})),
    [
      {type: 'conversation', name: undefined},
      {type: 'turn', name: undefined},
      {type: 'llm', name: undefined},
      {type: 'tool', name: 'lookup_local_options'},
      {type: 'subagent', name: 'researcher'},
      {type: 'tool', name: 'search_neighborhood_notes'},
      {type: 'tool', name: 'assemble_research_context'},
      {type: 'llm', name: undefined},
      {type: 'tool', name: 'assemble_final_context'},
      {type: 'llm', name: undefined},
    ],
  );

  const [
    conversation,
    turn,
    planningLlm,
    localTool,
    researcher,
    researchTool,
    researchContextTool,
    researchLlm,
    finalContextTool,
    finalLlm,
  ] = starts;
  assert.equal(conversation.options.conversationId, 'conversation-natural');
  assert.equal(turn.parentId, conversation.id);
  assert.equal(planningLlm.parentId, turn.id);
  assert.equal(localTool.parentId, turn.id);
  assert.equal(researcher.parentId, turn.id);
  assert.equal(researchTool.parentId, researcher.id);
  assert.equal(researchContextTool.parentId, researcher.id);
  assert.equal(researchLlm.parentId, researcher.id);
  assert.equal(finalContextTool.parentId, turn.id);
  assert.equal(finalLlm.parentId, turn.id);

  const toolEnds = recording.events.filter(
    event => event.event === 'end' && event.type === 'tool',
  );
  assert.match(toolEnds[0].result, /Seattle Art Museum/);
  assert.match(toolEnds[1].result, /Pioneer Square/);
  assert.match(toolEnds[2].result, /proposedPlan/);
  assert.match(toolEnds[2].result, /neighborhoodNotes/);
  assert.match(toolEnds[3].result, /originalRequest/);
  assert.match(toolEnds[3].result, /researcherReview/);
  assert.equal(recording.flushes, 1);
});

test('streams the completed natural workflow as OpenAI-compatible chunks', async () => {
  const recording = createRecordingTelemetry();
  const responses = [
    completion('plan-response', 'Compact plan.'),
    completion('research-response', 'Transit works.'),
    completion('final-response', 'A relaxed Seattle afternoon.', {
      created: 1_786_000_000,
    }),
  ];
  const planner = createTripPlanner({
    config,
    telemetry: recording.telemetry,
    completeInference: async () => responses.shift(),
  });

  const chunks = [];
  for await (const chunk of planner.stream(request, {
    conversationId: 'conversation-stream',
  })) {
    chunks.push(chunk);
  }

  assert.deepEqual(chunks, [
    {
      id: 'final-response',
      object: 'chat.completion.chunk',
      created: 1_786_000_000,
      model: config.runtimeId,
      choices: [
        {
          index: 0,
          delta: {role: 'assistant', content: 'A relaxed Seattle afternoon.'},
          finish_reason: null,
        },
      ],
    },
    {
      id: 'final-response',
      object: 'chat.completion.chunk',
      created: 1_786_000_000,
      model: config.runtimeId,
      choices: [{index: 0, delta: {}, finish_reason: 'stop'}],
      usage: {prompt_tokens: 20, completion_tokens: 10, total_tokens: 30},
    },
  ]);
  assert.equal(recording.flushes, 1);
});

test('preserves reasoning context for inference and callers but removes it from telemetry', async () => {
  const privateReasoning = 'private prior chain of thought';
  const requestWithReasoning = {
    ...request,
    messages: [
      request.messages[0],
      {role: 'user', content: 'First suggest a neighborhood.'},
      {
        role: 'assistant',
        content: 'Pioneer Square is convenient.',
        reasoning_content: privateReasoning,
      },
      request.messages[1],
    ],
  };
  const recording = createRecordingTelemetry();
  const inferenceRequests = [];
  const responses = [
    completion('plan-response', 'Compact plan.'),
    completion('research-response', 'Transit works.'),
    completion('final-response', 'A relaxed Seattle afternoon.', {
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: 'A relaxed Seattle afternoon.',
            reasoning_content: 'private final chain of thought',
          },
          finish_reason: 'stop',
        },
      ],
    }),
  ];
  const planner = createTripPlanner({
    config,
    telemetry: recording.telemetry,
    completeInference: async options => {
      inferenceRequests.push(options);
      return responses.shift();
    },
  });

  const result = await planner.complete(requestWithReasoning, {
    conversationId: 'conversation-reasoning',
  });

  assert.equal(
    inferenceRequests[0].messages[2].reasoning_content,
    privateReasoning,
  );
  assert.equal(
    result.choices[0].message.reasoning_content,
    'private final chain of thought',
  );
  assert.doesNotMatch(
    JSON.stringify(recording.records),
    /reasoning_content|private prior|private final/,
  );
});

test('closes the partial hierarchy and flushes once when research inference fails', async () => {
  const recording = createRecordingTelemetry();
  let call = 0;
  const planner = createTripPlanner({
    config,
    telemetry: recording.telemetry,
    completeInference: async () => {
      call += 1;
      if (call === 2) {
        throw new Error('research failed');
      }
      return completion('plan-response', 'Compact plan.');
    },
  });

  await assert.rejects(
    planner.complete(request, {conversationId: 'conversation-error'}),
    /research failed/,
  );

  assert.deepEqual(
    recording.events
      .filter(event => event.event === 'end')
      .map(event => event.type),
    ['llm', 'tool', 'tool', 'tool', 'llm', 'subagent', 'turn', 'conversation'],
  );
  assert.equal(recording.flushes, 1);
});
