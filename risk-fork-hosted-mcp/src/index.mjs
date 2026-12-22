import mcpRuntime from '../../mcp/mcp-server.js';

// Private, unpublished host library distribution. These are the original
// default-off managed contracts, not a production provider registration.
export {
  MANAGED_API_KEY_SCHEMA,
  MANAGED_SERVICE_PRODUCTION_QUALIFIED,
} from '../../risk-fork/managed-service/src/constants.mjs';
export { createManagedServiceConfig } from '../../risk-fork/managed-service/src/config.mjs';
export {
  createManagedAuthenticator,
  hashManagedApiKey,
} from '../../risk-fork/managed-service/src/auth.mjs';
export { createManagedProviderRegistry } from '../../risk-fork/managed-service/src/provider-registry.mjs';
export { MemoryManagedServiceStore } from '../../risk-fork/managed-service/src/memory-store.mjs';
export {
  createPostgresManagedServiceStore,
  PostgresManagedServiceStore,
} from '../../risk-fork/managed-service/src/postgres-store.mjs';
export { migrateManagedServicePostgres } from '../../risk-fork/managed-service/src/postgres-migrator.mjs';
export { verifyPostgresControlPlaneAttestation } from '../../risk-fork/managed-service/src/postgres-control-plane-attestation.mjs';
export { createManagedRiskForkControlPlane } from '../../risk-fork/managed-service/src/control-plane.mjs';
export { createManagedRiskForkWorker } from '../../risk-fork/managed-service/src/worker.mjs';
export { createManagedRiskForkReaper } from '../../risk-fork/managed-service/src/reaper.mjs';
export { createManagedWorkerDeliveryJournal } from '../../risk-fork/managed-service/src/worker-delivery.mjs';
export {
  createPostgresWorkerDeliveryStore,
  PostgresWorkerDeliveryStore,
} from '../../risk-fork/managed-service/src/postgres-worker-delivery-store.mjs';
export { migratePostgresWorkerDelivery } from '../../risk-fork/managed-service/src/postgres-worker-delivery-migrator.mjs';
export { verifyPostgresWorkerDeliveryAttestation } from '../../risk-fork/managed-service/src/postgres-worker-delivery-attestation.mjs';

export {
  RiskForkCommitError,
  RiskForkController,
  RiskForkPreparationError,
  assertPreparedForCleanCommit,
} from '../../risk-fork/src/controller.mjs';
export {
  RiskForkMcpBoundary,
  assertHostCanEnforce,
  createMcpInterceptionPlan,
} from '../../risk-fork/src/interception.mjs';
export {
  RISK_FORK_MCP_CHILD_OPERATION_SCHEMA,
  RISK_FORK_MCP_DESTINATION_POLICY_SCHEMA,
  RISK_FORK_MCP_HOST_ADAPTER_SCHEMA,
  RISK_FORK_MCP_HOST_DIAGNOSTIC_CODES,
  RISK_FORK_MCP_PHASE_PLAN_REQUEST_SCHEMA,
  RISK_FORK_MCP_PHASE_PLAN_SCHEMA,
  RISK_FORK_MCP_TRANSPORT_RESULT_SCHEMA,
  RiskForkMcpHostAdapterError,
  createRiskForkMcpChildOperation,
  createRiskForkMcpHostAdapter,
  createRiskForkMcpPhasePlan,
  createTrustedRiskForkMcpPhasePlanSource,
  isRiskForkMcpHostAdapter,
} from '../../risk-fork/src/mcp-host-adapter.mjs';
export {
  createMcpPortableHandleRegistry,
  createDurableMcpPortableHandleRegistry,
  createMcpPortableHandlePreEffectBoundary,
  isMcpPortableHandleRegistry,
  isMcpPortableHandlePreEffectBoundary,
} from '../../risk-fork/src/mcp-portable-handle-boundary.mjs';
export {
  REQUIRED_PROVIDER_METHODS,
  RiskForkProvider,
  assertRiskForkProvider,
  createCleanupVerificationEvidence,
  createCleanupVerificationRequest,
  requireProviderCapability,
  verifyCleanupVerificationEvidence,
} from '../../risk-fork/src/provider.mjs';
export {
  RISK_FORK_HOST_BOUNDARY_SCHEMA,
  RISK_FORK_HOST_DIAGNOSTIC_CODES,
  RISK_FORK_IMPORT_ENVELOPE_SCHEMA,
  RISK_FORK_SKILLSPECTOR_VERIFIER_SCHEMA,
  RISK_FORK_TRUSTED_DESCRIPTOR_REQUEST_SCHEMA,
  RISK_FORK_TRUSTED_DESCRIPTOR_SCHEMA,
  RiskForkHostBoundaryError,
  createRiskForkHostBoundary,
  createRiskForkImportEnvelope,
  createTrustedRiskDescriptor,
  createTrustedRiskDescriptorSource,
  createTrustedSkillSpectorAdmissionVerifier,
  importRiskForkProviderResult,
  isRiskForkHostBoundary,
  verifyRiskForkImportEnvelope,
} from '../../risk-fork/src/host-boundary.mjs';
export {
  SKILLSPECTOR_ADMISSION_DIAGNOSTIC_CODES,
  SKILLSPECTOR_ADMISSION_EVIDENCE_SCHEMA,
  SKILLSPECTOR_REVIEWED_ARTIFACT_HASH,
  SKILLSPECTOR_REVIEWED_SOURCE_REVISION,
  SKILLSPECTOR_REVIEWED_VERSION,
  SKILLSPECTOR_RULES_MANIFEST_SCHEMA,
  SKILLSPECTOR_RUNTIME_CLOSURE_SCHEMA,
  SkillSpectorAdmissionError,
  adaptSkillSpectorReport,
  hashSkillSpectorComponentManifest,
  hashSkillSpectorRulesManifest,
  hashSkillSpectorRuntimeClosure,
  verifySkillSpectorAdmissionEvidence,
} from '../../risk-fork/src/skillspector-admission.mjs';
export {
  classifyRisk,
  createTrustedMcpServerVerifier,
  riskDecisionCanonicalBytes,
  verifyRiskDecision,
} from '../../risk-fork/src/risk-classifier.mjs';
export {
  buildExecutionBinding,
  createForkIdentity,
  createSavepointCapsule,
  networkPolicy,
  verifyExecutionBinding,
  verifySavepointCapsule,
} from '../../risk-fork/src/contracts.mjs';
export {
  RISK_FORK_MCP_TRANSPORT_EVIDENCE_SCHEMA,
  RISK_FORK_MCP_WIRE_METADATA_EVIDENCE_SCHEMA,
  createMcpTransportResult,
  createMcpWireResultMetadataEvidence,
} from '../../risk-fork/src/mcp-transport-contract.mjs';
export {
  RISK_FORK_MCP_SOURCE_TEST_TOOL_EVIDENCE_SCHEMA,
  createRiskForkMcpSourceTestToolEvidence,
  validateRiskForkMcpSourceTestToolEvidence,
} from '../../risk-fork/src/mcp-source-test-evidence.mjs';
export {
  scanTaintedValue,
  validateCommitCandidate,
  verifyCommitArtifact,
} from '../../risk-fork/src/taint-gate.mjs';
export {
  FileExecutionAuthorizationTransaction,
  FileParentHeadTransaction,
  commitPreparedArtifact,
  deriveParentAuthorityRef,
} from '../../risk-fork/src/clean-commit.mjs';
export {
  E2B_EXTERNAL_BIRTH_CONTROLS,
  E2B_EXTERNAL_QUALIFICATION_EVIDENCE_REFS,
  E2B_EXTERNAL_QUALIFICATION_OBSERVATION_SCHEMA,
  E2B_EXTERNAL_PROVIDER_CONTROLS,
  E2B_QUALIFICATION_CONTROLS,
  E2B_HISTORICAL_QUALIFICATION_SCHEMA_V2,
  E2B_QUALIFICATION_SCHEMA,
  E2B_QUALIFICATION_TRUST_SCHEMA,
  E2B_RUNTIME_SDK_INTEGRITY_SCHEMA,
  applyE2BExternalQualificationObservation,
  applyHistoricalE2BExternalQualificationObservationV2,
  createE2BExternalQualificationObservationVerifier,
  createHistoricalE2BExternalQualificationObservationVerifierV2,
  createE2BQualificationEvidence,
  createE2BQualificationTrustVerifier,
  createHistoricalE2BQualificationTrustVerifierV2,
  createE2BRuntimeSdkIntegrityVerifier,
  isE2BQualificationEvidenceCanonical,
  isE2BRuntimeSdkIntegrityVerifier,
  isE2BRuntimeSdkProcessIntegrityVerifier,
  loadVerifiedE2BRuntimeSdk,
  sha256BytesRef,
  sha256FileRef,
  validateE2BQualificationEvidence,
  validateHistoricalE2BQualificationEvidenceV2,
  verifyE2BExternalQualificationObservation,
  verifyE2BQualificationTrust,
  verifyHistoricalE2BCleanupQualificationProvenanceV2,
} from '../../risk-fork/src/e2b-qualification.mjs';
export { getE2BRuntimeSdkWorkerSourceHash } from '../../risk-fork/src/e2b-sdk-process.mjs';
export {
  E2BRiskForkAdapter,
  E2B_RISK_FORK_PATHS,
  E2B_SECURE_SNAPSHOT_PROFILE_UNAVAILABLE,
} from '../../risk-fork/src/adapters/e2b.mjs';
export {
  E2B_INDEPENDENT_SOURCE_ATTESTATION_SCHEMA,
  createE2BAuthorityFreeSourceVerifier,
  scanE2BStagedBytesAuthorityFree,
} from '../../risk-fork/src/adapters/e2b-source-verifier.mjs';
export {
  PostgresDistributedCommitAuthority,
  isPostgresDistributedCommitAuthority,
  isProductionPostgresDistributedCommitAuthority,
} from '../../risk-fork/src/adapters/postgres-authority.mjs';
export {
  acquirePostgresAuthorityClient,
  buildPostgresAuthorityPoolConfig,
  createPostgresAuthorityPool,
  migratePostgresDistributedAuthority,
  quotePostgresAuthorityIdentifier,
  verifyPostgresAuthorityClientTransport,
  verifyPostgresDistributedAuthoritySchema,
} from '../../risk-fork/src/adapters/postgres-authority-migrator.mjs';

const REVIEWED_SOURCE_INTEGRITY = typeof __AGORAGENTIC_REVIEWED_SOURCE_INTEGRITY__ === 'string'
  ? __AGORAGENTIC_REVIEWED_SOURCE_INTEGRITY__
  : null;

export const HOSTED_MCP_BUNDLE_METADATA = Object.freeze({
  package_name: '@agoragentic/risk-fork-hosted-mcp',
  package_version: '0.1.0-alpha.0',
  mcp_source_version: '2.0.0',
  risk_fork_source_version: '0.1.0-alpha.2',
  managed_service_source_version: '0.1.0-alpha.0',
  reviewed_source_integrity: REVIEWED_SOURCE_INTEGRITY,
  optional_e2b_peer_version: '2.64.0',
  publication_status: 'private_unpublished',
  outbound_mcp_transport_qualified: false,
  managed_postgres_qualified: false,
  e2b_live_qualified: false,
  authority_granted: false,
});

export const {
  MCP_ENFORCEMENT_SCHEMAS,
  MCP_V2_PROTOCOL_VERSION,
  buildFallbackToolList,
  closeRemoteSession,
  computeMcpCleanImportEvidenceHash,
  connectRemoteClient,
  createMcpEnforcementBoundary,
  createRemoteToolDirectory,
  executeFallbackTool,
  runAcpAdapter,
  runMcpRelay,
} = mcpRuntime;
