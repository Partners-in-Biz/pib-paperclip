import { expect, it } from "vitest";
import { projectRoutes } from "../routes/projects.js";
import { DOOR_CASES, expectedDoorAnswer, restrictedDoorCases, type DoorRoute } from "./helpers/restricted-door-cases.js";

/**
 * PAR-17405 (PAR-17397 stage 1, plan 5.0): the shared door-case helper run
 * against a row that is still closed. Every case keeps today's answer,
 * recorded with `DOOR_CASES_RECORD=1`. Stage 3 (PAR-17407) opened
 * `PUT /api/projects/:id/repositories`, so the live run moved to
 * `PUT /api/projects/:id/git-authorization` (stage 4 opens it); the unit test
 * below keeps the repositories row as its example.
 */

const CLOSED = "403 MEMBER_RESTRICTED";
/** The project the handler answers with, as an unrestricted caller sees it. */
const PROJECT = "200 {archivedAt,codebase,color,companyId,createdAt,description,env,executionWorkspacePolicy,gitAuthorizationGrantId,"
  + "gitAuthorizedByUserId,goalId,goalIds,goals,icon,id,leadAgentId,managedByPlugin,name,pauseReason,pausedAt,personalOwnerUserId,"
  + "primaryWorkspace,privacyOwnerUserId,status,targetDate,updatedAt,urlKey,visibility,workspaceProvider,workspaces}";

const ROUTE: DoorRoute = {
  row: "PUT /api/projects/:id/repositories",
  body: { repositoryIds: [] },
  routers: (db) => [projectRoutes(db)],
  today: {
    "bound session": CLOSED,
    "run JWT for him": CLOSED,
    "agent key for him": CLOSED,
    "project he cannot read": CLOSED,
    "project in another company": CLOSED,
    "unknown project": CLOSED,
    "unrestricted member": PROJECT,
    "instance admin": PROJECT,
    "local board": PROJECT,
    "restricted at off": PROJECT,
    // The guard records a would-refuse and the handler runs.
    "restricted at report": PROJECT,
    "switch off": CLOSED,
    // The guard answers from the fields the session carries and never reads the lists.
    "restriction read throws": CLOSED,
  },
};

it("once a stage opens a row, the helper pins runs and keys to 403, a failed read to 503, the rest to today's", () => {
  const opened = { ...ROUTE, opened: "200 {repositories}" };
  const expected = Object.fromEntries(DOOR_CASES.map((name) => [name, expectedDoorAnswer(opened, name)]));
  expect(expected).toEqual({
    ...ROUTE.today,
    "bound session": "200 {repositories}",
    "run JWT for him": CLOSED,
    "agent key for him": CLOSED,
    "restriction read throws": "503 MEMBER_RESTRICTION_UNAVAILABLE",
    // Only byte-equal to each other (and not a success).
    "project he cannot read": null,
    "project in another company": null,
    "unknown project": null,
  });
});

await restrictedDoorCases({
  row: "PUT /api/projects/:id/git-authorization",
  body: { grantId: null },
  routers: (db) => [projectRoutes(db)],
  today: {
    "bound session": CLOSED,
    "run JWT for him": CLOSED,
    "agent key for him": CLOSED,
    "project he cannot read": CLOSED,
    "project in another company": CLOSED,
    "unknown project": CLOSED,
    "unrestricted member": "200 {authorizedByUserId,grantId,options}",
    "instance admin": "200 {authorizedByUserId,grantId,options}",
    "local board": "200 {authorizedByUserId,grantId,options}",
    "restricted at off": "200 {authorizedByUserId,grantId,options}",
    "restricted at report": "200 {authorizedByUserId,grantId,options}",
    "switch off": CLOSED,
    "restriction read throws": CLOSED,
  },
});
