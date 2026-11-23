import { boot } from './app.js';
import { installSelects } from './selects.js';
import { installTooltips } from './tooltip.js';

installTooltips();
installSelects();
boot();
