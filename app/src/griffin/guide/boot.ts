import { bootFirstRun } from './firstRun';

/** Started as this module loads, before any other module of the app has run. */
export const firstRun = bootFirstRun();
