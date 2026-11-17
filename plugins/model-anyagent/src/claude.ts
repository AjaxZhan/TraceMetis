import { ClaudeAdapter } from '@chao-peng/anyagent';
import type * as ClaudeSdkModule from '@anthropic-ai/claude-agent-sdk';

type ClaudeSdk = Pick<typeof ClaudeSdkModule, 'query'>;

/** Use the adapter's SDK loader to opt into user settings without changing AnyAgent's defaults. */
export function claudeAdapter(
  userSettings: boolean,
  load: () => Promise<ClaudeSdk> = () => import('@anthropic-ai/claude-agent-sdk'),
): ClaudeAdapter {
  return new ClaudeAdapter({
    load: async () => {
      const sdk = await load();
      return {
        query: (args: Parameters<ClaudeSdk['query']>[0]) =>
          sdk.query({
            ...args,
            options: {
              ...args.options,
              settingSources: userSettings ? ['user'] : [],
            },
          }),
      };
    },
  });
}
