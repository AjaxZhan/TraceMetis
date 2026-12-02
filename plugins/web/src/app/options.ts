import type { ConfigOption, ConfigView } from '../shared/protocol.js';
import { t, type MessageKey } from './i18n.js';

type Kind = 'agents' | 'protocols' | 'efforts' | 'stages';

/** Catalog keys of the options the service offers, by kind and id; product names stay as they are. */
const KEYS: Readonly<
  Record<Kind, Readonly<Record<string, { label?: MessageKey; description: MessageKey }>>>
> = {
  agents: {
    claude: { description: 'shell.option.agent.claude' },
    codex: { description: 'shell.option.agent.codex' },
    pi: { description: 'shell.option.agent.pi' },
    cursor: { description: 'shell.option.agent.cursor' },
    codebuddy: { description: 'shell.option.agent.codebuddy' },
    antigravity: { description: 'shell.option.agent.antigravity' },
  },
  protocols: {
    'anthropic-compatible': {
      label: 'shell.option.protocol.anthropic',
      description: 'shell.option.protocol.anthropicHelp',
    },
    'openai-compatible': {
      label: 'shell.option.protocol.openai',
      description: 'shell.option.protocol.openaiHelp',
    },
    litellm: {
      label: 'shell.option.protocol.litellm',
      description: 'shell.option.protocol.litellmHelp',
    },
  },
  efforts: {
    low: { label: 'shell.option.effort.low', description: 'shell.option.effort.lowHelp' },
    medium: { label: 'shell.option.effort.medium', description: 'shell.option.effort.mediumHelp' },
    high: { label: 'shell.option.effort.high', description: 'shell.option.effort.highHelp' },
  },
  stages: {
    label: { label: 'shell.stage.label', description: 'shell.option.stage.labelHelp' },
    organize: { label: 'shell.stage.organize', description: 'shell.option.stage.organizeHelp' },
    name: { label: 'shell.stage.name', description: 'shell.option.stage.nameHelp' },
    present: { label: 'shell.stage.present', description: 'shell.option.stage.presentHelp' },
  },
};

/** An option the service offers, in the interface language when its id is known. */
export function localOption(kind: Kind, option: ConfigOption): ConfigOption {
  const keys = KEYS[kind][option.id];
  if (!keys) return option;
  return {
    ...option,
    label: keys.label ? t(keys.label) : option.label,
    ...(option.description !== undefined ? { description: t(keys.description) } : {}),
  };
}

/** The view's options in the interface language. */
export function localOptions(view: ConfigView): ConfigView['options'] {
  const o = view.options;
  return {
    ...o,
    agents: o.agents.map((x) => localOption('agents', x)),
    protocols: o.protocols.map((x) => localOption('protocols', x)),
    efforts: o.efforts.map((x) => localOption('efforts', x)),
    stages: o.stages.map((x) => localOption('stages', x)),
  };
}
