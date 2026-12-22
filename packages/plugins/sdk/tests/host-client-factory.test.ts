import { describe, expect, it, vi } from "vitest";

import type { HostServices } from "../src/host-client-factory.js";
import {
  CapabilityDeniedError,
  createHostClientHandlers,
  InvocationScopeDeniedError,
  unconfiguredCompanyMessage,
} from "../src/host-client-factory.js";
import { PLUGIN_RPC_ERROR_CODES } from "../src/protocol.js";

describe("createHostClientHandlers invocation company scope", () => {
  it("rejects worker-selected config and secret company ids without a host invocation scope", async () => {
    const configGet = vi.fn(async () => ({ apiKeyRef: "unreachable" }));
    const secretsResolve = vi.fn(async () => "unreachable");
    const services = {
      config: { get: configGet },
      secrets: { resolve: secretsResolve },
    } as unknown as HostServices;

    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: ["secrets.read-ref"],
      services,
    });

    await expect(
      handlers["config.get"]({ companyId: "company-a" }),
    ).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    await expect(
      handlers["secrets.resolve"]({
        companyId: "company-a",
        secretRef: { type: "secret_ref", secretId: "secret-a" },
      }),
    ).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    expect(configGet).not.toHaveBeenCalled();
    expect(secretsResolve).not.toHaveBeenCalled();
  });

  it("allows explicit config and secret company ids only when they match the host invocation scope", async () => {
    const configGet = vi.fn(async () => ({ apiKeyRef: "ref" }));
    const secretsResolve = vi.fn(async () => "resolved");
    const services = {
      config: { get: configGet },
      secrets: { resolve: secretsResolve },
    } as unknown as HostServices;

    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: ["secrets.read-ref"],
      services,
    });
    const context = { invocationScope: { companyId: "company-a" } };

    await expect(
      handlers["config.get"]({ companyId: "company-a" }, context),
    ).resolves.toEqual({ apiKeyRef: "ref" });
    await expect(
      handlers["secrets.resolve"]({
        companyId: "company-a",
        secretRef: { type: "secret_ref", secretId: "secret-a" },
      }, context),
    ).resolves.toBe("resolved");

    expect(configGet).toHaveBeenCalledWith({ companyId: "company-a" }, context);
    expect(secretsResolve).toHaveBeenCalledWith({
      companyId: "company-a",
      secretRef: { type: "secret_ref", secretId: "secret-a" },
    }, context);
  });

  // PAR-17088: the host-proven tool run in the context is the wake's cause when
  // the plugin names none, so the handlers must hand the context on.
  it("passes the host call context to issues.requestWakeup and issues.requestWakeups", async () => {
    const requestWakeup = vi.fn(async () => ({ queued: true, runId: "run-2" }));
    const requestWakeups = vi.fn(async () => []);
    const services = { issues: { requestWakeup, requestWakeups } } as unknown as HostServices;
    const handlers = createHostClientHandlers({ pluginId: "paperclip.test", capabilities: ["issues.wakeup"], services });
    const context = { invocationScope: { companyId: "company-a", toolRun: { agentId: "agent-1", runId: "run-1" } } };
    await handlers["issues.requestWakeup"]({ issueId: "issue-1", companyId: "company-a" }, context);
    await handlers["issues.requestWakeups"]({ issueIds: ["issue-1"], companyId: "company-a" }, context);
    expect(requestWakeup).toHaveBeenCalledWith({ issueId: "issue-1", companyId: "company-a" }, context);
    expect(requestWakeups).toHaveBeenCalledWith({ issueIds: ["issue-1"], companyId: "company-a" }, context);
  });

  it("rejects company-scoped host calls outside the current invocation company", async () => {
    const projectsList = vi.fn(async () => []);
    const services = {
      projects: {
        list: projectsList,
      },
    } as unknown as HostServices;

    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: ["projects.read"],
      services,
    });

    await expect(
      handlers["projects.list"](
        { companyId: "company-b" },
        { invocationScope: { companyId: "company-a" } },
      ),
    ).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    await expect(
      handlers["projects.list"](
        { companyId: "company-b" },
        { invocationScope: { companyId: "company-a" } },
      ),
    ).rejects.toMatchObject({
      code: PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED,
    });
    expect(projectsList).not.toHaveBeenCalled();
  });

  it("filters companies.list to the current invocation company", async () => {
    const services = {
      companies: {
        list: vi.fn(async () => [
          { id: "company-a", name: "Company A" },
          { id: "company-b", name: "Company B" },
        ]),
      },
    } as unknown as HostServices;

    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: ["companies.read"],
      services,
    });

    await expect(
      handlers["companies.list"](
        {},
        { invocationScope: { companyId: "company-a" } },
      ),
    ).resolves.toEqual([{ id: "company-a", name: "Company A" }]);
  });

  describe("companies.list actionableOnly (PAR-11072 T2)", () => {
    const rows = [
      { id: "company-a", name: "Company A" },
      { id: "company-b", name: "Company B" },
      { id: "company-c", name: "Company C" },
    ];
    function setup(listImpl?: (params: unknown, filter?: { companyIds?: readonly string[] }) => Promise<unknown>) {
      const list = vi.fn(listImpl ?? (async () => rows));
      const handlers = createHostClientHandlers({
        pluginId: "paperclip.test",
        capabilities: ["companies.read"],
        services: { companies: { list } } as unknown as HostServices,
      });
      return { list, handlers };
    }

    it("outside an invocation, without the param, returns every company and passes no filter", async () => {
      const { list, handlers } = setup();
      await expect(handlers["companies.list"]({ limit: 10 }, { actionableCompanyIds: ["company-b"] })).resolves.toEqual(rows);
      expect(list).toHaveBeenCalledWith({ limit: 10, offset: undefined });
    });

    it("outside an invocation, actionableOnly returns the configured set and hands the filter to the service", async () => {
      const { list, handlers } = setup();
      await expect(
        handlers["companies.list"]({ actionableOnly: true, limit: 1 }, { actionableCompanyIds: ["company-c"] }),
      ).resolves.toEqual([rows[2]]);
      expect(list).toHaveBeenCalledWith({ limit: 1, offset: undefined }, { companyIds: ["company-c"] });
    });

    it("outside an invocation with no configured company, actionableOnly returns nothing", async () => {
      const { handlers } = setup();
      await expect(handlers["companies.list"]({ actionableOnly: true }, {})).resolves.toEqual([]);
    });

    it("inside an invocation, actionableOnly returns the invocation company even without saved settings", async () => {
      const { list, handlers } = setup();
      await expect(
        handlers["companies.list"](
          { actionableOnly: true },
          { invocationScope: { companyId: "company-b" }, actionableCompanyIds: ["company-c"] },
        ),
      ).resolves.toEqual([rows[1]]);
      expect(list).toHaveBeenCalledWith({ limit: undefined, offset: undefined }, { companyIds: ["company-b"] });
    });

    it("never widens the answer when a service ignores the filter, and never forwards worker-sent extras", async () => {
      const { list, handlers } = setup();
      await expect(
        handlers["companies.list"](
          { actionableOnly: true, companyIds: ["company-a"] } as never,
          { actionableCompanyIds: ["company-b"] },
        ),
      ).resolves.toEqual([rows[1]]);
      expect(list.mock.calls[0]?.[0]).toEqual({ limit: undefined, offset: undefined });
    });
  });

  it("rejects company-scope store access for a different company", async () => {
    const stateGet = vi.fn(async () => null);
    const services = {
      state: {
        get: stateGet,
      },
    } as unknown as HostServices;

    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: ["plugin.state.read"],
      services,
    });

    await expect(
      handlers["state.get"](
        { scopeKind: "company", scopeId: "company-b", stateKey: "settings" },
        { invocationScope: { companyId: "company-a" } },
      ),
    ).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    expect(stateGet).not.toHaveBeenCalled();
  });

  it.each([
    [
      "access.members.list",
      "access.members.read",
      { companyId: "company-a" },
      (services: HostServices) => vi.mocked(services.access.listMembers),
    ],
    [
      "access.members.update",
      "access.members.write",
      { companyId: "company-a", memberId: "member-a", patch: { status: "active" } },
      (services: HostServices) => vi.mocked(services.access.updateMember),
    ],
    [
      "authorization.grants.set",
      "authorization.grants.write",
      { companyId: "company-a", principalType: "agent", principalId: "agent-a", grants: [] },
      (services: HostServices) => vi.mocked(services.authorization.setGrants),
    ],
    [
      "authorization.policies.update",
      "authorization.policies.write",
      { companyId: "company-a", resourceType: "agent", resourceId: "agent-a", policy: null },
      (services: HostServices) => vi.mocked(services.authorization.updatePolicy),
    ],
    [
      "authorization.audit.search",
      "authorization.audit.read",
      { companyId: "company-a" },
      (services: HostServices) => vi.mocked(services.authorization.searchAudit),
    ],
  ] as const)(
    "rejects %s when the plugin lacks %s",
    async (method, capability, params, getDelegate) => {
      const services = {
        access: {
          listMembers: vi.fn(async () => []),
          updateMember: vi.fn(async () => ({ id: "member-a" })),
        },
        authorization: {
          setGrants: vi.fn(async () => []),
          updatePolicy: vi.fn(async () => ({ policy: null })),
          searchAudit: vi.fn(async () => []),
        },
      } as unknown as HostServices;
      const handlers = createHostClientHandlers({
        pluginId: "paperclip.test",
        capabilities: [],
        services,
      });

      await expect(
        (handlers as Record<string, (input: unknown) => Promise<unknown>>)[method](params),
      ).rejects.toMatchObject({
        name: "CapabilityDeniedError",
        message: expect.stringContaining(capability),
      });
      await expect(
        (handlers as Record<string, (input: unknown) => Promise<unknown>>)[method](params),
      ).rejects.toBeInstanceOf(CapabilityDeniedError);
      expect(getDelegate(services)).not.toHaveBeenCalled();
    },
  );

  it("checks invocation company scope before exposing authorization data", async () => {
    const searchAudit = vi.fn(async () => []);
    const services = {
      authorization: {
        searchAudit,
      },
    } as unknown as HostServices;
    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: ["authorization.audit.read"],
      services,
    });

    await expect(
      handlers["authorization.audit.search"](
        { companyId: "company-b" },
        { invocationScope: { companyId: "company-a" } },
      ),
    ).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    expect(searchAudit).not.toHaveBeenCalled();
  });

  it("rejects a human-attributed createComment call when only issue.comments.create is granted", async () => {
    const createComment = vi.fn(async () => ({ id: "comment-1" }));
    const services = {
      issues: { createComment },
    } as unknown as HostServices;
    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: ["issue.comments.create"],
      services,
    });
    const context = { invocationScope: { companyId: "company-a" } };

    await expect(
      handlers["issues.createComment"]({
        issueId: "issue-a",
        body: "hello",
        companyId: "company-a",
        actorUserId: "user-a",
      }, context),
    ).rejects.toBeInstanceOf(CapabilityDeniedError);
    expect(createComment).not.toHaveBeenCalled();
  });

  it("allows a human-attributed createComment call once issue.comments.create_human_attributed is also granted", async () => {
    const createComment = vi.fn(async () => ({ id: "comment-1" }));
    const services = {
      issues: { createComment },
    } as unknown as HostServices;
    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: ["issue.comments.create", "issue.comments.create_human_attributed"],
      services,
    });
    const context = { invocationScope: { companyId: "company-a" } };

    await expect(
      handlers["issues.createComment"]({
        issueId: "issue-a",
        body: "hello",
        companyId: "company-a",
        actorUserId: "user-a",
      }, context),
    ).resolves.toEqual({ id: "comment-1" });
    // The call context reaches the host (PAR-16697 stage 1b: it carries the proven tool run).
    expect(createComment).toHaveBeenCalledWith({
      issueId: "issue-a",
      body: "hello",
      companyId: "company-a",
      actorUserId: "user-a",
    }, context);
  });

  it("still allows a plain agent-attributed createComment call without the human-attribution capability", async () => {
    const createComment = vi.fn(async () => ({ id: "comment-2" }));
    const services = {
      issues: { createComment },
    } as unknown as HostServices;
    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: ["issue.comments.create"],
      services,
    });
    const context = { invocationScope: { companyId: "company-a" } };

    await expect(
      handlers["issues.createComment"]({
        issueId: "issue-a",
        body: "hello",
        companyId: "company-a",
        authorAgentId: "agent-a",
      }, context),
    ).resolves.toEqual({ id: "comment-2" });
    expect(createComment).toHaveBeenCalled();
  });
});

describe("createHostClientHandlers scope refusal reasons (PAR-11072)", () => {
  function make() {
    const companiesGet = vi.fn(async () => ({ id: "x" }));
    const configGet = vi.fn(async () => ({}));
    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: ["companies.read"],
      services: { companies: { get: companiesGet }, config: { get: configGet } } as unknown as HostServices,
    });
    return { handlers, companiesGet, configGet };
  }
  const refusal = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as InvocationScopeDeniedError);

  it("says the named company has no saved settings when the host marks it unconfigured", async () => {
    const { handlers, companiesGet, configGet } = make();
    const context = { unconfiguredCompanyId: "company-9" };
    for (const err of [
      await refusal(handlers["companies.get"]({ companyId: "company-9" }, context)),
      await refusal(handlers["config.get"]({ companyId: "company-9" }, context)),
    ]) {
      expect(err).toBeInstanceOf(InvocationScopeDeniedError);
      expect(err?.message).toContain(unconfiguredCompanyMessage("company-9"));
      expect(err?.message).toContain("company context is required");
      expect(err).toMatchObject({ reason: "unconfigured_company", requestedCompanyId: "company-9" });
    }
    expect(companiesGet).not.toHaveBeenCalled();
    expect(configGet).not.toHaveBeenCalled();
  });

  it("falls back to the plain text when the marked company is not the one requested", async () => {
    const { handlers, companiesGet } = make();
    const err = await refusal(handlers["companies.get"]({ companyId: "company-8" }, { unconfiguredCompanyId: "company-9" }));
    expect(err?.message).toMatch(/: company context is required$/);
    expect(err).toMatchObject({ reason: "no_company", requestedCompanyId: "company-8" });
    expect(companiesGet).not.toHaveBeenCalled();
  });

  it("gives no_company to a call with no company context and none named", async () => {
    const { handlers } = make();
    const err = await refusal(handlers["config.get"]({}));
    expect(err).toMatchObject({ reason: "no_company", requestedCompanyId: undefined });
  });

  it("gives unknown_invocation to an invalid invocation scope", async () => {
    const { handlers } = make();
    const err = await refusal(handlers["companies.get"]({ companyId: "company-1" }, { invalidInvocationScope: true }));
    expect(err?.message).toContain("unknown invocation scope");
    expect(err).toMatchObject({ reason: "unknown_invocation" });
  });

  it("leaves reason unset for a cross-company call inside an invocation", async () => {
    const { handlers } = make();
    const err = await refusal(handlers["companies.get"]({ companyId: "company-b" }, { invocationScope: { companyId: "company-a" } }));
    expect(err).toMatchObject({ reason: undefined, requestedCompanyId: "company-b" });
  });
});

describe("createHostClientHandlers capability gating for LOOA-641 methods", () => {
  const context = { invocationScope: { companyId: "company-a" } };

  it("denies issues.respondInteraction without issue.interactions.respond", async () => {
    const respondInteraction = vi.fn(async () => ({ interaction: { id: "i" }, applied: true }));
    const services = { issues: { respondInteraction } } as unknown as HostServices;
    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      // A read grant must not confer the ability to respond.
      capabilities: ["issue.interactions.read"],
      services,
    });
    await expect(
      handlers["issues.respondInteraction"]({
        issueId: "issue-a", interactionId: "int-a", companyId: "company-a", action: "accept", actorUserId: "user-a",
      }, context),
    ).rejects.toBeInstanceOf(CapabilityDeniedError);
    expect(respondInteraction).not.toHaveBeenCalled();
  });

  it("allows issues.respondInteraction with issue.interactions.respond", async () => {
    const respondInteraction = vi.fn(async () => ({ interaction: { id: "i" }, applied: true }));
    const services = { issues: { respondInteraction } } as unknown as HostServices;
    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: ["issue.interactions.respond"],
      services,
    });
    await expect(
      handlers["issues.respondInteraction"]({
        issueId: "issue-a", interactionId: "int-a", companyId: "company-a", action: "accept", actorUserId: "user-a",
      }, context),
    ).resolves.toEqual({ interaction: { id: "i" }, applied: true });
    expect(respondInteraction).toHaveBeenCalledOnce();
  });

  it("denies approvals.decide without approvals.respond", async () => {
    const decide = vi.fn(async () => ({ approval: { id: "a" }, applied: true }));
    const services = { approvals: { decide } } as unknown as HostServices;
    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      // A read grant must not confer the ability to decide.
      capabilities: ["approvals.read"],
      services,
    });
    await expect(
      handlers["approvals.decide"]({
        approvalId: "a", companyId: "company-a", action: "approve", actorUserId: "user-a",
      }, context),
    ).rejects.toBeInstanceOf(CapabilityDeniedError);
    expect(decide).not.toHaveBeenCalled();
  });

  it("allows approvals.decide with approvals.respond", async () => {
    const decide = vi.fn(async () => ({ approval: { id: "a" }, applied: true }));
    const services = { approvals: { decide } } as unknown as HostServices;
    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: ["approvals.respond"],
      services,
    });
    await expect(
      handlers["approvals.decide"]({
        approvalId: "a", companyId: "company-a", action: "approve", actorUserId: "user-a",
      }, context),
    ).resolves.toEqual({ approval: { id: "a" }, applied: true });
    expect(decide).toHaveBeenCalledOnce();
  });

  it("denies read methods without their read capability", async () => {
    const listInteractions = vi.fn(async () => []);
    const list = vi.fn(async () => []);
    const getAttachmentContent = vi.fn(async () => null);
    const createAttachment = vi.fn(async () => ({ id: "att-1" }));
    const services = {
      issues: { listInteractions, getAttachmentContent, createAttachment },
      approvals: { list },
    } as unknown as HostServices;
    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: [],
      services,
    });
    await expect(
      handlers["issues.listInteractions"]({ issueId: "i", companyId: "company-a" }, context),
    ).rejects.toBeInstanceOf(CapabilityDeniedError);
    await expect(
      handlers["approvals.list"]({ companyId: "company-a" }, context),
    ).rejects.toBeInstanceOf(CapabilityDeniedError);
    await expect(
      handlers["issues.getAttachmentContent"]({ attachmentId: "at", companyId: "company-a" }, context),
    ).rejects.toBeInstanceOf(CapabilityDeniedError);
    await expect(
      handlers["issues.createAttachment"](
        { issueId: "i", companyId: "company-a", filename: "a.png", contentType: "image/png", contentBase64: "AQID" },
        context,
      ),
    ).rejects.toBeInstanceOf(CapabilityDeniedError);
    expect(listInteractions).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(getAttachmentContent).not.toHaveBeenCalled();
    expect(createAttachment).not.toHaveBeenCalled();
  });

  it("allows issues.createAttachment with issue.attachments.write within company scope", async () => {
    const createAttachment = vi.fn(async () => ({ id: "att-1", contentPath: "/api/attachments/att-1/content" }));
    const services = { issues: { createAttachment } } as unknown as HostServices;
    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: ["issue.attachments.write"],
      services,
    });
    await expect(
      handlers["issues.createAttachment"](
        { issueId: "i", companyId: "company-a", filename: "a.png", contentType: "image/png", contentBase64: "AQID" },
        context,
      ),
    ).resolves.toMatchObject({ id: "att-1" });
    expect(createAttachment).toHaveBeenCalledOnce();
    await expect(
      handlers["issues.createAttachment"](
        { issueId: "i", companyId: "company-b", filename: "a.png", contentType: "image/png", contentBase64: "AQID" },
        context,
      ),
    ).rejects.toBeInstanceOf(InvocationScopeDeniedError);
  });

  it("enforces invocation company scope on the new methods", async () => {
    const list = vi.fn(async () => []);
    const services = { approvals: { list } } as unknown as HostServices;
    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: ["approvals.read"],
      services,
    });
    // Requesting company-b while scoped to company-a must be denied.
    await expect(
      handlers["approvals.list"]({ companyId: "company-b" }, context),
    ).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    expect(list).not.toHaveBeenCalled();
  });

  it("after the invocation ends, admits company-less reads and refuses a company read with -32005 (PAR-11232)", async () => {
    // The Cockpit's own checks rest on this: a company read after each part tells the run whether it can still read.
    const query = vi.fn(async () => [{ ok: 1 }]);
    const stateGet = vi.fn(async () => "v");
    const companiesGet = vi.fn(async () => ({ id: "company-a" }));
    const services = { db: { query }, state: { get: stateGet }, companies: { get: companiesGet } } as unknown as HostServices;
    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: ["database.namespace.read", "plugin.state.read", "companies.read"],
      services,
    });
    const dead = { ...context, invalidInvocationScope: true };
    await expect(handlers["db.query"]({ sql: "SELECT 1" }, dead)).resolves.toEqual([{ ok: 1 }]);
    await expect(handlers["state.get"]({ scopeKind: "instance", stateKey: "k" }, dead)).resolves.toBe("v");
    const refused = await handlers["companies.get"]({ companyId: "company-a" }, dead).then(() => null, (e: unknown) => e);
    expect(refused).toBeInstanceOf(InvocationScopeDeniedError);
    expect((refused as InvocationScopeDeniedError).code).toBe(-32005);
    expect(PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED).toBe(-32005);
    expect(companiesGet).not.toHaveBeenCalled();
  });
});


describe("agent runtime reader", () => {
  it.each(["getRuntime", "getRuntimeIdentity"] as const)("requires lifecycle capability and invocation company for %s", async method => {
    const getRuntime = vi.fn(async () => null);
    const services = { agents: { [method]: getRuntime } } as unknown as HostServices;
    const params = { companyId: "company-a", agentId: "agent-a" };
    const context = { invocationScope: { companyId: "company-a" } };
    const denied = createHostClientHandlers({ pluginId: "runtime", capabilities: ["agents.read"], services });
    await expect(denied[`agents.${method}`](params, context)).rejects.toBeInstanceOf(CapabilityDeniedError);
    const allowed = createHostClientHandlers({ pluginId: "runtime", capabilities: ["agents.lifecycle.manage"], services });
    await expect(allowed[`agents.${method}`](params, { invocationScope: { companyId: "other" } })).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    expect(getRuntime).not.toHaveBeenCalled();
    await expect(allowed[`agents.${method}`](params, context)).resolves.toBeNull();
    expect(getRuntime).toHaveBeenCalledOnce();
  });
});

describe("project instance secrets", () => {
  it("requires the capability and host-authorized company scope", async () => {
    const getInstanceSecrets = vi.fn(async () => ({ mount_grants: "fixture" }));
    const services = { projects: { getInstanceSecrets } } as unknown as HostServices;
    const params = { companyId: "company-a", projectId: "project-a" };
    const context = { invocationScope: { companyId: "company-a" } };
    const denied = createHostClientHandlers({ pluginId: "fixture", capabilities: [], services });
    await expect(denied["projects.getInstanceSecrets"](params, context)).rejects.toBeInstanceOf(CapabilityDeniedError);
    const allowed = createHostClientHandlers({ pluginId: "fixture", capabilities: ["projects.instance-secrets"], services });
    await expect(allowed["projects.getInstanceSecrets"](params)).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    await expect(allowed["projects.getInstanceSecrets"](params, { invocationScope: { companyId: "other" } })).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    expect(getInstanceSecrets).not.toHaveBeenCalled();
    await expect(allowed["projects.getInstanceSecrets"](params, context)).resolves.toEqual({ mount_grants: "fixture" });
    expect(getInstanceSecrets).toHaveBeenCalledWith(params);
  });
});

describe("project Git credentials", () => {
  it("requires capability, company, project and repository scope before calling credential services", async () => {
    const resolveGitCredential = vi.fn(async () => "transient-token");
    const services = { projects: { resolveGitCredential } } as unknown as HostServices;
    const params = { companyId: "company-a", projectId: "project-a", workspaceId: "workspace-a" };
    const context = { invocationScope: { companyId: "company-a", projectGit: { projectId: "project-a", workspaceId: "workspace-a", runId: "run-a", agentId: "agent-a" } } };
    const denied = createHostClientHandlers({ pluginId: "fixture", capabilities: [], services });
    await expect(denied["projects.resolveGitCredential"](params, context)).rejects.toBeInstanceOf(CapabilityDeniedError);
    const allowed = createHostClientHandlers({ pluginId: "fixture", capabilities: ["projects.git-credentials"], services });
    for (const invalid of [undefined, { invocationScope: { companyId: "other" } },
      { invocationScope: { companyId: "company-a" } },
      { invocationScope: { companyId: "company-a", projectGit: { projectId: "other" } } },
      { invocationScope: { companyId: "company-a", projectGit: { projectId: "project-a", workspaceId: "other" } } },
      { ...context, invalidInvocationScope: true }]) {
      await expect(allowed["projects.resolveGitCredential"](params, invalid)).rejects.toThrow();
    }
    expect(resolveGitCredential).not.toHaveBeenCalled();
    await expect(allowed["projects.resolveGitCredential"](params, context)).resolves.toBe("transient-token");
    expect(resolveGitCredential).toHaveBeenCalledWith(params, context);
  });
});

// PAR-15533: issues.get hands the host service the call context, so the host
// can see a host-proven tool run. The gate stays `issues.read`.
describe("createHostClientHandlers issues.get call context", () => {
  it("passes the host-owned invocation scope, toolRun included, to the issues service", async () => {
    const get = vi.fn(async () => ({ id: "issue-p" }));
    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: ["issues.read", "issues.read.run-bound-private"],
      services: { issues: { get } } as unknown as HostServices,
    });
    const context = {
      invocationScope: { companyId: "company-a", actingPersonId: "person-o", toolRun: { agentId: "agent-a", runId: "run-a" } },
    };
    const params = { issueId: "issue-p", companyId: "company-a" };
    await expect(handlers["issues.get"](params, context)).resolves.toEqual({ id: "issue-p" });
    expect(get).toHaveBeenCalledWith(params, context);
  });

  it("still needs issues.read; the opt-in alone does not open issues.get", async () => {
    const get = vi.fn(async () => ({ id: "issue-p" }));
    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: ["issues.read.run-bound-private"],
      services: { issues: { get } } as unknown as HostServices,
    });
    await expect(handlers["issues.get"]({ issueId: "issue-p", companyId: "company-a" }, {
      invocationScope: { companyId: "company-a" },
    })).rejects.toBeInstanceOf(CapabilityDeniedError);
    expect(get).not.toHaveBeenCalled();
  });
});

describe("createHostClientHandlers attachment reads call context (PAR-22444)", () => {
  it("passes the host-owned invocation scope to listAttachments and getAttachmentContent", async () => {
    const listAttachments = vi.fn(async () => []);
    const getAttachmentContent = vi.fn(async () => null);
    const handlers = createHostClientHandlers({
      pluginId: "paperclip.test",
      capabilities: ["issue.attachments.read"],
      services: { issues: { listAttachments, getAttachmentContent } } as unknown as HostServices,
    });
    const context = {
      invocationScope: { companyId: "company-a", actingPersonId: "person-o", toolRun: { agentId: "agent-a", runId: "run-a" } },
    };
    const listParams = { issueId: "issue-p", companyId: "company-a" };
    const contentParams = { attachmentId: "attachment-p", companyId: "company-a" };
    await handlers["issues.listAttachments"](listParams, context);
    await handlers["issues.getAttachmentContent"](contentParams, context);
    expect(listAttachments).toHaveBeenCalledWith(listParams, context);
    expect(getAttachmentContent).toHaveBeenCalledWith(contentParams, context);
  });
});
