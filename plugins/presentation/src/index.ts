export {
  displayPlugin as default,
  displayPlugin,
  detailsPlugin,
  parseConfig,
  generateDisplay,
  generateDetails,
  acceptedDetails,
  wantsDetail,
} from './stages.js';
export type { Config, DisplayStage, DetailsStage } from './stages.js';
export { presentationFromNames, type NamedDisplay } from './names.js';
export type { Inputs } from './context.js';
