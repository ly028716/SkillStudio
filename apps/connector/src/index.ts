import { discoverHarnesses } from "@skillstudio/harness-core";
import type { HarnessDiscoveryPort } from "@skillstudio/contracts";

import { createHarnessesService } from "./harnesses/service.js";
import { RuleSessionStore } from "./auth/sessions.js";
import { createConnectorServer } from "./http/server.js";
import { parseConnectorPort } from "./port.js";
import { RuleRepository } from "./rules/repository.js";
import { ConnectorStateStore, connectorDataDirectory } from "./state/store.js";
import { EvaluationService } from "./evaluation/service.js";

const nonExecutingDiscoveryPort: HarnessDiscoveryPort = {
  find: async () => null,
  version: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
  isFile: async () => false,
  readText: async () => null,
  pythonVersion: async () => null,
  now: () => new Date().toISOString(),
};

const port = parseConnectorPort(process.env.SKILLSTUDIO_PORT);
const harnesses = createHarnessesService({
  discoverHarnesses: () => discoverHarnesses(nonExecutingDiscoveryPort, {
    hermesSourceCheckout: null,
    deepseekSourceCheckout: null,
  }),
});
const rules = new RuleRepository();
const connector = createConnectorServer({
  port,
  host: process.env.SKILLSTUDIO_HOST ?? "127.0.0.1",
  harnesses,
  rules,
  sessions: new RuleSessionStore(process.env.SKILLSTUDIO_BOOTSTRAP_TOKEN),
  stateStore: new ConnectorStateStore(connectorDataDirectory()),
  evaluation: new EvaluationService(rules, connectorDataDirectory()),
});

void connector.restore().then(() => connector.listen()).then((listeningPort) => {
  process.stdout.write(`SkillStudio connector listening on http://127.0.0.1:${listeningPort}\n`);
}).catch((error: unknown) => {
  process.stderr.write(`SkillStudio connector startup failed: ${error instanceof Error ? error.message : "state restoration failed"}\n`);
  process.exitCode = 1;
});
