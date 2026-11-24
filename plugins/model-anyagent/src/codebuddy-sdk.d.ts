/**
 * The part of `@tencent-ai/agent-sdk` this plugin calls. The package's own declarations fail
 * strict library checks, so tsconfig.json maps the package name to this file.
 */
export type SessionOptions = { readonly [key: string]: unknown };
export declare function unstable_v2_createSession(options: SessionOptions): unknown;
export declare function unstable_v2_resumeSession(
  sessionId: string,
  options: SessionOptions,
): unknown;
export declare function query(params: SessionOptions): unknown;
