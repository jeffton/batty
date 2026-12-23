import { afterAll, beforeAll, vi } from "vite-plus/test";
import { registerRemoteWorkerPairingTests } from "./remote-workers.integration-pairing";
import { registerRemoteWorkerExecutionTests } from "./remote-workers.integration-execution";
import { registerRemoteWorkerCatalogTests } from "./remote-workers.integration-catalog";
import { registerRemoteWorkerFilesTests } from "./remote-workers.integration-files";
import { registerRemoteWorkerRecoveryTests } from "./remote-workers.integration-recovery";
import { registerRemoteChildGuardTests } from "./remote-workers.integration-child-guard";
import { registerRemoteTaskTests } from "./remote-workers.integration-tasks";

beforeAll(() => vi.stubEnv("PI_OFFLINE", "1"));
afterAll(() => vi.unstubAllEnvs());

registerRemoteWorkerPairingTests();
registerRemoteWorkerExecutionTests();
registerRemoteWorkerRecoveryTests();
registerRemoteChildGuardTests();
registerRemoteTaskTests();
registerRemoteWorkerCatalogTests();
registerRemoteWorkerFilesTests();
