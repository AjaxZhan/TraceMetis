import { ClaudeAdapter } from '@tracemetis/anyagent';
import type * as ClaudeSdkModule from '@anthropic-ai/claude-agent-sdk';
import type { Effort } from '@tracemetis/core';

type ClaudeSdk = Pick<typeof ClaudeSdkModule, 'query'>;

/**
 * Use the adapter's SDK loader to opt into user settings without changing AnyAgent's defaults.
 * `effort` is read at each query, so successive turns of one session can differ.
 */
export function claudeAdapter(
  userSettings: boolean,
  load: () => Promise<ClaudeSdk> = () => import('@anthropic-ai/claude-agent-sdk'),
  effort: () => Effort | undefined = () => undefined,
): ClaudeAdapter {
  return new ClaudeAdapter({
    load: async () => {
      const sdk = await load();
      return {
        query: (args: Parameters<ClaudeSdk['query']>[0]) => {
          const level = effort();
          return sdk.query({
            ...args,
            options: {
              ...args.options,
              settingSources: userSettings ? ['user'] : [],
              ...(level ? { effort: level } : {}),
            },
          });
        },
      };
    },
  });
}
