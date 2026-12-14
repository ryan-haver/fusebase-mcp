import { it } from "vitest";
import assert from "node:assert/strict";
import { FusebaseClient } from "../../src/client.js";
import { FusebaseApiError } from "../../src/write-safety.js";

it("keeps project and pagination arguments on the expected read and folder endpoints", async () => {
  const client = Object.create(FusebaseClient.prototype);
  client.ensureAutomationAuth = async () => ({ projectId: "p" });
  const requests = [];
  client.request = async (path, opts = {}) => {
    requests.push([path, opts.method ?? "GET", opts.body && JSON.parse(opts.body)]);
    return {};
  };
  await client.listAutomationFlows();
  await client.listAutomationFlows("other", "next+");
  await client.getAutomationFlow("flow/id");
  await client.listFlowRuns();
  await client.listFlowRuns("other", 7);
  await client.getAutomationFlags();
  await client.listAutomationFolders();
  await client.listAutomationFolders("next+");
  await client.getAutomationUser();
  await client.createAutomationFolder("Sample");
  await client.deleteAutomationFolder("folder/id");
  const prefix = "/automation/api/v1/";
  const paths = [
    "flows?projectId=p",
    "flows?projectId=other&cursor=next%2B",
    "flows/flow%2Fid",
    "flow-runs?limit=20&projectId=p",
    "flow-runs?limit=7&projectId=other",
    "flags",
    "folders",
    "folders?cursor=next%2B",
    "users/me",
  ];
  assert.deepEqual(requests, [
    ...paths.map((path) => [prefix + path, "GET", undefined]),
    [prefix + "folders", "POST", { displayName: "Sample", color: "teal" }],
    [prefix + "folders/folder%2Fid", "DELETE", undefined],
  ]);
});

// Test request serialization only. These methods are installed on an object with
// no session, keys, base URL, fetch implementation or remote request transport.
it("serializes every flow update and falls back only on an unambiguous missing route", async () => {
  const operations = [];
  const service = Object.create(FusebaseClient.prototype);
  const root = "/automation/api/v1";
  const requestBody = { marker: "offline" };
  let failStatus = 0;
  service.ensureAutomationAuth = async () => ({ projectId: "project" });
  service.request = async (path, opts = {}) => {
    operations.push([path, opts.method, opts.body === undefined ? null : JSON.parse(opts.body)]);
    if (failStatus && path.endsWith("/runs")) throw new FusebaseApiError("fixture " + failStatus, failStatus, "", "");
    return { id: "test" };
  };
  const expected = [];
  await service.createAutomationFlow("Sample", "folder");
  expected.push([root + "/flows", "POST", { displayName: "Sample", projectId: "project", folderId: "folder" }]);
  const path = root + "/flows/fixture";
  for (const [type, request] of Object.entries({
    CHANGE_NAME: { displayName: "Test" },
    CHANGE_STATUS: { status: "DISABLED" },
    UPDATE_TRIGGER: requestBody,
    ADD_ACTION: requestBody,
    UPDATE_ACTION: requestBody,
    LOCK_AND_PUBLISH: {},
  })) {
    const op = type.startsWith("CHANGE_")
      ? { type, ...request }
      : type === "LOCK_AND_PUBLISH"
        ? { type }
        : { type, request };
    await service.updateAutomationFlow("fixture", op);
    expected.push([path, "POST", { type, request }]);
    if (type !== "LOCK_AND_PUBLISH")
      await assert.rejects(service.updateAutomationFlow("fixture", { type }), /requires/);
  }
  for (const method of ["triggerAutomationFlow", "triggerN8nFlow"]) {
    for (const status of [0, 404, 408, 409, 425, 429, 500, 503]) {
      failStatus = status;
      const result = service[method]("fixture", requestBody);
      expected.push([path + "/runs", "POST", { payload: requestBody }]);
      if (status === 0 || status === 404) {
        await result;
        if (status === 404) expected.push([root + "/webhooks/fixture", "POST", requestBody]);
      } else await assert.rejects(result, (e) => e.status === status);
      assert.deepEqual(operations, expected);
    }
  }
  await service.deleteAutomationFlow("fixture");
  expected.push([path, "DELETE", null]);
  assert.deepEqual(operations, expected);
});
