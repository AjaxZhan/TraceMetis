import { CodeBuddyAdapter } from '@tracemetis/anyagent';
import type { Effort } from '@tracemetis/core';

type Options = { readonly [key: string]: unknown };
interface CodeBuddySdk {
  unstable_v2_createSession(options: Options): unknown;
  unstable_v2_resumeSession(id: string, options: Options): unknown;
  query?(params: Options): unknown;
}

/**
 * Use the adapter's SDK loader to set each turn's effort. Every turn opens its own CodeBuddy
 * session, so `effort` is read when the session is created or resumed.
 */
export function codebuddyAdapter(
  load: () => Promise<CodeBuddySdk> = () => import('@tencent-ai/agent-sdk'),
  effort: () => Effort | undefined = () => undefined,
): CodeBuddyAdapter {
  const withEffort = (options: Options): Options => {
    const level = effort();
    return level ? { ...options, effort: level } : options;
  };
  return new CodeBuddyAdapter({
    load: async () => {
      const sdk = await load();
      return {
        unstable_v2_createSession: (options: Options) =>
          sdk.unstable_v2_createSession(withEffort(options)),
        unstable_v2_resumeSession: (id: string, options: Options) =>
          sdk.unstable_v2_resumeSession(id, withEffort(options)),
        ...(sdk.query ? { query: (params: Options) => sdk.query!(params) } : {}),
      } satisfies CodeBuddySdk;
    },
  });
}
