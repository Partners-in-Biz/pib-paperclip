const readline = require("node:readline");

let nextRequestId = 1;
const pendingNested = new Map();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendNestedHostRequest(originalRequest, invocationId) {
  const nestedId = `nested-${nextRequestId++}`;
  // `executeTool` carries its input in `parameters`, `onEvent` in the event payload.
  const params = originalRequest.params?.params ?? originalRequest.params?.parameters
    ?? originalRequest.params?.event?.payload ?? {};
  const mode = params.mode;
  const requestedCompanyId = params.requestedCompanyId;
  const hostMethod = params.hostMethod || "companies.get";
  if (hostMethod === "streams.emit") {
    // Stream notifications are fire-and-forget: send one, then answer the
    // outer call so the test can read what the host delivered.
    const notification = {
      jsonrpc: "2.0",
      method: "streams.emit",
      params: { channel: "probe", companyId: requestedCompanyId, event: { ok: true } },
    };
    if (mode === "echo") notification.paperclipInvocationId = invocationId;
    send(notification);
    send({ jsonrpc: "2.0", id: originalRequest.id, result: { sent: true } });
    return;
  }
  // `nestedParams` sends exactly these params, for shapes the switch below
  // does not build (instance state, wildcard key, unfiltered subscribe, ...).
  const builtParams = params.nestedParams ? params.nestedParams : hostMethod === "secrets.resolve"
    ? {
        companyId: requestedCompanyId,
        secretRef: {
          type: "secret_ref",
          secretId: params.secretId || "11111111-1111-4111-8111-111111111111",
        },
        configPath: params.configPath || "apiKeyRef",
      }
    : hostMethod === "state.get"
    ? {
        // Company-scoped state key — the shape a proactive gateway loop uses
        // (ctx.state.get with scopeKind "company"). The host derives the
        // requested company from scopeId, not companyId.
        scopeKind: "company",
        scopeId: requestedCompanyId,
        namespace: params.namespace || "ns",
        stateKey: params.stateKey || "key",
      }
    : hostMethod === "events.subscribe"
    ? {
        // The subscribe shape the SDK issues from setup() via
        // ctx.events.on(name, { companyId }, fn): the requested company lives in
        // filter.companyId, NOT a top-level companyId. The host resolver must
        // mirror the SDK gate and read it from there (LOOA-695).
        eventPattern: params.eventPattern || "issue.updated",
        filter: { companyId: requestedCompanyId },
      }
    : {
        companyId: requestedCompanyId,
      };
  // `revealInvocationId` puts the live invocation id in the nested params, so a
  // test can make another worker echo it (PAR-15533, a foreign id).
  const nestedParams = params.revealInvocationId
    ? { ...builtParams, revealedInvocationId: invocationId }
    : builtParams;
  const nestedRequest = {
    jsonrpc: "2.0",
    id: nestedId,
    method: hostMethod,
    params: nestedParams,
  };

  if (mode === "echo") {
    nestedRequest.paperclipInvocationId = invocationId;
  } else if (mode === "unknown") {
    nestedRequest.paperclipInvocationId = "unknown-invocation";
  } else if (mode === "given") {
    nestedRequest.paperclipInvocationId = params.givenInvocationId;
  }

  pendingNested.set(nestedId, { originalId: originalRequest.id, asToolResult: params.asToolResult === true });
  send(nestedRequest);
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);

  if (message.id && pendingNested.has(message.id)) {
    const { originalId, asToolResult } = pendingNested.get(message.id);
    pendingNested.delete(message.id);
    if (message.error) {
      send({
        jsonrpc: "2.0",
        id: originalId,
        error: message.error,
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      id: originalId,
      // `asToolResult` answers an `executeTool` call in the tool result shape.
      result: asToolResult ? { content: JSON.stringify(message.result ?? null) } : message.result,
    });
    return;
  }

  const method = message && typeof message.method === "string" ? message.method : null;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        ok: true,
        supportedMethods: ["getData", "performAction", "resourceLifecycle", "workspaceOperation", "executeTool", "onEvent"],
      },
    });
    return;
  }

  if (["getData", "performAction", "resourceLifecycle", "workspaceOperation", "executeTool", "onEvent"].includes(method)) {
    sendNestedHostRequest(message, message.paperclipInvocation?.id);
    return;
  }

  if (method === "shutdown") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {},
    });
    setImmediate(() => process.exit(0));
    return;
  }

  send({
    jsonrpc: "2.0",
    id: message.id,
    error: {
      code: -32601,
      message: `Unhandled method: ${method}`,
    },
  });
});
