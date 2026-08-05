const LOCAL_OPTIONS = {
  coffee: {
    name: 'Storyville Coffee at Pike Place',
    note: 'A relaxed central starting point near the market.',
  },
  indoorBackup: {
    name: 'Seattle Art Museum',
    note: 'An easy indoor stop a short walk from Pike Place.',
  },
  dinner: {
    name: 'Pioneer Square dinner',
    note: 'Several casual options near Link light rail and frequent buses.',
  },
  transit: {
    name: 'Link light rail',
    note: 'Use Westlake or Pioneer Square stations to keep transfers simple.',
  },
};

const NEIGHBORHOOD_NOTES = {
  neighborhood: 'Pioneer Square',
  notes: [
    'It is walkable from downtown attractions.',
    'It has straightforward Link light rail access.',
    'It offers several dinner choices without adding a long transfer.',
  ],
};

export function createTripPlanner({config, telemetry, completeInference}) {
  return {
    async complete(request, {conversationId, signal} = {}) {
      return telemetry.runIsolated(async () => {
        const conversation = telemetry.startConversation({
          conversationId,
          agentName: config.runtimeName,
          model: config.runtimeId,
        });
        let turn;
        let failure;
        try {
          turn = conversation.startTurn({
            model: config.runtimeId,
            userMessage: getLastUserMessage(request.messages),
            systemInstructions: getSystemInstructions(request.messages),
          });

          const plan = await runLlm({
            parent: turn,
            config,
            completeInference,
            messages: request.messages,
            signal,
          });

          const localOptions = recordTool(
            turn,
            'lookup_local_options',
            {city: 'Seattle', interests: ['coffee', 'indoor backup', 'dinner', 'transit']},
            LOCAL_OPTIONS,
          );

          const researcher = turn.startSubagent({
            name: 'researcher',
            model: config.inferenceModel,
            systemInstructions: ['Check that the route is compact and transit-friendly.'],
          });
          let researchFailure;
          let research;
          try {
            const neighborhoodNotes = recordTool(
              researcher,
              'search_neighborhood_notes',
              {neighborhood: 'Pioneer Square'},
              NEIGHBORHOOD_NOTES,
            );
            const researchContext = recordTool(
              researcher,
              'assemble_research_context',
              {sources: ['proposed_plan', 'local_options', 'neighborhood_notes']},
              {
                proposedPlan: assistantText(plan),
                localOptions,
                neighborhoodNotes,
              },
            );
            research = await runLlm({
              parent: researcher,
              config,
              completeInference,
              messages: [
                {
                  role: 'system',
                  content:
                    'Check the proposed Seattle afternoon for route quality and transit simplicity. The assistant message contains runtime-assembled context to review.',
                },
                {
                  role: 'assistant',
                  content: JSON.stringify(researchContext),
                },
              ],
              signal,
            });
          } catch (error) {
            researchFailure = error;
            throw error;
          } finally {
            researcher.end(endOptions(researchFailure));
          }

          const finalContext = recordTool(
            turn,
            'assemble_final_context',
            {
              sources: [
                'original_request',
                'proposed_plan',
                'local_options',
                'researcher_review',
              ],
            },
            {
              originalRequest: sanitizeTelemetryMessages(request.messages),
              proposedPlan: assistantText(plan),
              localOptions,
              researcherReview: assistantText(research),
            },
          );
          const finalResult = await runLlm({
            parent: turn,
            config,
            completeInference,
            messages: [
              {
                role: 'system',
                content:
                  'Write the final answer as a natural, concise afternoon plan. Use only the runtime-assembled context in the assistant message.',
              },
              {
                role: 'assistant',
                content: JSON.stringify(finalContext),
              },
            ],
            signal,
          });

          const outputMessages = assistantMessages(finalResult);
          turn.record({
            messages: sanitizeTelemetryMessages(request.messages),
            outputMessages,
          });
          return {...finalResult, model: config.runtimeId};
        } catch (error) {
          failure = error;
          throw error;
        } finally {
          try {
            turn?.end(endOptions(failure));
          } finally {
            try {
              conversation.end(endOptions(failure));
            } finally {
              await telemetry.flush();
            }
          }
        }
      });
    },

    async *stream(request, options = {}) {
      const result = await this.complete(request, options);
      const baseChunk = {
        id: result.id,
        object: 'chat.completion.chunk',
        created: result.created,
        model: config.runtimeId,
      };
      const choices = Array.isArray(result.choices) ? result.choices : [];
      yield {
        ...baseChunk,
        choices: choices.map((choice, index) => ({
          index: Number.isInteger(choice?.index) ? choice.index : index,
          delta:
            choice?.message !== null && typeof choice?.message === 'object'
              ? {...choice.message}
              : {},
          finish_reason: null,
        })),
      };
      const terminal = {
        ...baseChunk,
        choices: choices.map((choice, index) => ({
          index: Number.isInteger(choice?.index) ? choice.index : index,
          delta: {},
          finish_reason:
            typeof choice?.finish_reason === 'string'
              ? choice.finish_reason
              : 'stop',
        })),
      };
      if (result.usage !== undefined) {
        terminal.usage = result.usage;
      }
      yield terminal;
    },
  };
}

async function runLlm({parent, config, completeInference, messages, signal}) {
  const llm = parent.startLLM({
    model: config.inferenceModel,
    providerName: 'wandb-inference',
    systemInstructions: getSystemInstructions(messages),
  });
  let failure;
  try {
    const result = await completeInference({messages, signal});
    const record = {
      inputMessages: sanitizeTelemetryMessages(messages),
      outputMessages: assistantMessages(result),
      usage: toUsage(result.usage),
    };
    if (typeof result.id === 'string') {
      record.responseId = result.id;
    }
    if (typeof result.model === 'string') {
      record.responseModel = result.model;
    }
    const finishReasons = Array.isArray(result.choices)
      ? result.choices
          .map(choice => choice?.finish_reason)
          .filter(reason => typeof reason === 'string')
      : [];
    if (finishReasons.length > 0) {
      record.finishReasons = finishReasons;
    }
    llm.record(record);
    return result;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    llm.end(endOptions(failure));
  }
}

function recordTool(parent, name, args, result) {
  const tool = parent.startTool({name, args: JSON.stringify(args)});
  let failure;
  try {
    tool.result = JSON.stringify(result);
    return result;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    tool.end(endOptions(failure));
  }
}

function assistantText(result) {
  const content = result?.choices?.[0]?.message?.content;
  return typeof content === 'string' ? content : '';
}

function assistantMessages(result) {
  if (!Array.isArray(result?.choices)) {
    return [];
  }
  return result.choices.flatMap(choice => {
    const content = choice?.message?.content;
    return typeof content === 'string'
      ? [{role: 'assistant', content}]
      : [];
  });
}

function getSystemInstructions(messages) {
  return messages.flatMap(message =>
    ['system', 'developer'].includes(message?.role) && typeof message.content === 'string'
      ? [message.content]
      : [],
  );
}

function getLastUserMessage(messages) {
  return [...messages]
    .reverse()
    .find(message => message?.role === 'user' && typeof message.content === 'string')
    ?.content ?? '';
}

function toUsage(usage) {
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) {
    return {};
  }
  return {
    inputTokens: numberOrUndefined(usage.prompt_tokens),
    outputTokens: numberOrUndefined(usage.completion_tokens),
  };
}

function numberOrUndefined(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function sanitizeTelemetryMessages(messages) {
  return messages
    .map(sanitizeTelemetryValue)
    .filter(message => message !== undefined);
}

function sanitizeTelemetryValue(value) {
  if (Array.isArray(value)) {
    return value
      .map(sanitizeTelemetryValue)
      .filter(item => item !== undefined);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (value.type === 'reasoning' || value.type === 'thinking') {
    return undefined;
  }
  const sanitized = {};
  for (const [key, item] of Object.entries(value)) {
    if (key.toLowerCase().includes('reasoning') || key.toLowerCase().includes('thinking')) {
      continue;
    }
    const sanitizedItem = sanitizeTelemetryValue(item);
    if (sanitizedItem !== undefined) {
      sanitized[key] = sanitizedItem;
    }
  }
  return sanitized;
}

function endOptions(error) {
  return error === undefined ? undefined : {error};
}
