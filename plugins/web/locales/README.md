# Web interface text

Every word the web app and its exported pages show comes from here.
`node tooling/locales.mjs` compiles `en/*.json` and `zh/*.json` into `src/locales.gen.ts`.
Code reads text with `t(key, params)` and counted phrases with `tp(oneKey, otherKey, n)` from
`src/app/i18n.ts`; tables built once per module go through `localized(() => …)` so they follow a
switch. The header's 中/EN button, between the theme and Settings, switches the language. The web app saves the choice as
`uiLanguage` in the configuration file; an exported page keeps it in the browser
(`localStorage['tracemetis.uiLanguage']`). Otherwise the browser's language decides.

## Files and keys

One JSON file per area, each area's keys under its own prefix (`home.*` in `home.json`, etc.), so
pages can be translated apart. Every key in `zh` must exist in `en`, with the same `{placeholders}`.
English text holds no Han characters.

## Terms

| English | 中文 |
| --- | --- |
| agent (Claude Code, Codex, …) | 智能体 |
| session | 会话 |
| analysis / analyses | 分析 |
| goal tree | 目标树 |
| goal | 目标 |
| action | 动作 |
| detail card | 详情卡 |
| model | 模型 |
| provider | 服务商 |
| budget | 预算 |
| source (of sessions) | 来源 |
| scan | 扫描 |
| settings | 设置 |
| token | token |
