// @ts-check
/**
 * @file Public REA kernel surface (`merci-sdk/rea`).
 */
export { storeFileNameFor } from '../../support/store-id.mjs';
export {
    REA_PHASE,
    REA_RECORD_TYPE,
    REA_RUN_STATUS,
    REA_STOP_REASON,
    REA_DECISION_KIND,
    REA_COMPLETION_POLICY,
    createRunState,
    createLoopRecord
} from './records.mjs';
export { evaluateStop } from './stop-policy.mjs';
export {
    runVerifiers,
    createContractVerifier,
    createDeliverableVerifier
} from './verification.mjs';
export {
    createApprovalRequest,
    findPendingApprovals,
    resolveApprovalRecord
} from './approval.mjs';
export {
    LocalFileRunTrajectoryStore,
    InMemoryRunTrajectoryStore,
    TRAJECTORY_STORE_VERSION
} from './trajectory.mjs';
export { createLoopBudgetHandle } from './budget.mjs';
export { createReaRun } from './controller.mjs';
export {
    createChatReaRun,
    chatIntentFromMessages,
    finishChatRun,
    throwForReaStop,
    legacyFinishReasonFor
} from './chat-adapter.mjs';
