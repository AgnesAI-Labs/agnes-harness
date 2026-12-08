/**
 * capability: tool:approvalGrants.list
 *
 * 覆盖三件事：授权文件缺失时返回空清单、状态与过滤条件生效、工具按
 * ctx.tools.register(spec, handler) 的形态注册一次。
 */

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { listApprovalGrants, registerApprovalGrantsList } from "./approval-grants-list.mjs";

async function withStore(payload, run) {
  const dir = await mkdtemp(path.join(tmpdir(), "agh-clawlens-grants-"));
  const file = path.join(dir, "approval-grants.json");
  await writeFile(file, JSON.stringify(payload), "utf8");
  try {
    return await run(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("missing store returns an empty grant list", async () => {
  const missing = path.join(tmpdir(), `agh-clawlens-missing-${process.pid}`, "approval-grants.json");
  const result = await listApprovalGrants({}, { storePath: missing });
  assert.equal(result.total, 0);
  assert.equal(result.returned, 0);
  assert.deepEqual(result.grants, []);
});

test("filters by agent and status and reports expiry", async () => {
  const now = Date.parse("2026-05-01T10:00:00.000Z");
  await withStore(
    {
      grants: [
        {
          id: "ag_1",
          agentId: "main",
          toolName: "exec",
          pattern: "git push *",
          status: "granted",
          grantedAt: "2026-05-01T09:00:00.000Z",
          expiresAt: "2026-05-02T09:00:00.000Z",
        },
        {
          id: "ag_2",
          agentId: "main",
          toolName: "message",
          status: "granted",
          grantedAt: "2026-05-01T08:00:00.000Z",
          expiresAt: "2026-05-01T09:00:00.000Z",
        },
        {
          id: "ag_3",
          agentId: "ops",
          toolName: "exec",
          status: "revoked",
        },
      ],
    },
    async (storePath) => {
      const granted = await listApprovalGrants(
        { agentId: "main", status: "granted" },
        { storePath, now },
      );
      assert.equal(granted.total, 1);
      assert.equal(granted.grants[0].id, "ag_1");

      const all = await listApprovalGrants({}, { storePath, now });
      assert.equal(all.total, 3);
      assert.deepEqual(
        all.grants.map((grant) => grant.status),
        ["granted", "expired", "revoked"],
      );

      const byTool = await listApprovalGrants({ toolName: "exec" }, { storePath, now });
      assert.deepEqual(
        byTool.grants.map((grant) => grant.id),
        ["ag_1", "ag_3"],
      );
    },
  );
});

test("registers approvalGrants.list through ctx.tools.register", () => {
  const calls = [];
  const ctx = {
    tools: {
      register: (spec, handler) => calls.push({ spec, handler }),
    },
    config: { approvalGrantsPath: "/tmp/agh-clawlens-grants-test.json" },
  };

  const result = registerApprovalGrantsList(ctx);

  assert.equal(result.tool, "approvalGrants.list");
  assert.equal(result.storePath, "/tmp/agh-clawlens-grants-test.json");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].spec.name, "approvalGrants.list");
  assert.equal(typeof calls[0].handler, "function");
});
