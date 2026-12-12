import { expect, it } from "vitest";
import { projectRoutes } from "../routes/projects.js";
import { DOOR_CASES, expectedDoorAnswer, restrictedDoorCases, type DoorRoute } from "./helpers/restricted-door-cases.js";

/**
 * PAR-17405 (PAR-17397 stage 1, plan 5.0): the shared door-case helper run
 * against a row that is still closed. Every case keeps today's answer,
 * recorded with `DOOR_CASES_RECORD=1`. Stage 3 (PAR-17407) opened
 * `PUT /api/projects/:id/repositories` and stage 4 (PAR-17408) opened
 * `GET`/`PUT /api/projects/:id/git-authorization`, so the live run moved to the
 * still-closed `DELETE /api/projects/:id`; the unit test below keeps the
 * repositories row as its example.
 */

const CLOSED = "403 MEMBER_RESTRICTED";
/** What `DELETE /api/projects/:id` answers an unrestricted caller (recorded, route code unchanged). */
const DELETED = "200 {archivedAt,color,companyId,createdAt,description,env,executionWorkspacePolicy,gitAuthorizationGrantId,"
  + "gitAuthorizedByUserId,goalId,icon,id,leadAgentId,name,pauseReason,pausedAt,personalOwnerUserId,privacyOwnerUserId,status,"
  + "targetDate,updatedAt,urlKey,visibility}";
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
  row: "DELETE /api/projects/:id",
  routers: (db) => [projectRoutes(db)],
  today: {
    "bound session": CLOSED,
    "run JWT for him": CLOSED,
    "agent key for him": CLOSED,
    "project he cannot read": CLOSED,
    "project in another company": CLOSED,
    "unknown project": CLOSED,
    "unrestricted member": DELETED,
    "instance admin": DELETED,
    "local board": DELETED,
    "restricted at off": DELETED,
    "restricted at report": DELETED,
    "switch off": CLOSED,
    "restriction read throws": CLOSED,
  },
});
