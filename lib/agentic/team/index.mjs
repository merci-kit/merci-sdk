// @ts-check
/**
 * @file Public Team surface (`merci-sdk/team`).
 */
export { TEAM_VERSION, TEAM_STATUS, normalizeTeamRecord } from './records.mjs';
export { TEAM_STORE_VERSION, LocalFileTeamStore, InMemoryTeamStore } from './store.mjs';
export { TeamService, createTeamService } from './service.mjs';
export { registerSpawnWorker, settleSpawnServices } from './lifecycle.mjs';
