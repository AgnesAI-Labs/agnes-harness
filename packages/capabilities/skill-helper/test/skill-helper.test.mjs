import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { apply, createSkillHelper } from "../index.mjs";

const SKILL_MD = [
  "---",
  "name: mstar-artifacts",
  "description: Plan files and reports.",
  "---",
  "",
  "# mstar-artifacts",
  "",
  "Body text.",
  "",
].join("\n");

async function withWorkspace(run) {
  const workspace = await mkdtemp(path.join(tmpdir(), "skill-helper-"));
  try {
    const dir = path.join(workspace, "skills", "mstar-artifacts");
    await mkdir(path.join(dir, "references"), { recursive: true });
    await writeFile(path.join(dir, "SKILL.md"), SKILL_MD, "utf8");
    await writeFile(path.join(dir, "references", "plan-files-and-reports.md"), "reference body", "utf8");
    return await run(workspace);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

test("returns the skill index with front matter and shipped files", async () => {
  await withWorkspace(async (workspace) => {
    const tool = createSkillHelper({ workspaceRoot: workspace, skillsRoot: "skills" });
    const result = await tool.handler({ skill: "mstar-artifacts" });
    assert.equal(result.ok, true);
    assert.equal(result.capability, "tool:skill-helper");
    assert.equal(result.frontmatter.name, "mstar-artifacts");
    assert.deepEqual(result.files, ["SKILL.md", "references/plan-files-and-reports.md"]);
    assert.match(result.content, /# mstar-artifacts/);
  });
});

test("returns a reference file by relative path", async () => {
  await withWorkspace(async (workspace) => {
    const tool = createSkillHelper({ workspaceRoot: workspace, skillsRoot: "skills" });
    const result = await tool.handler({
      skill: "mstar-artifacts",
      reference: "references/plan-files-and-reports.md",
    });
    assert.equal(result.ok, true);
    assert.equal(result.path, "references/plan-files-and-reports.md");
    assert.equal(result.content, "reference body");
  });
});

test("refuses a reference that escapes the skill directory", async () => {
  await withWorkspace(async (workspace) => {
    const tool = createSkillHelper({ workspaceRoot: workspace, skillsRoot: "skills" });
    const result = await tool.handler({ skill: "mstar-artifacts", reference: "../../package.json" });
    assert.equal(result.ok, false);
    assert.equal(result.code, "path-outside-skill");
  });
});

test("refuses an unknown skill", async () => {
  await withWorkspace(async (workspace) => {
    const tool = createSkillHelper({ workspaceRoot: workspace, skillsRoot: "skills" });
    const result = await tool.handler({ skill: "missing" });
    assert.equal(result.ok, false);
    assert.equal(result.code, "skill-not-found");
  });
});

test("apply registers the tool on ctx.tools", async () => {
  await withWorkspace(async (workspace) => {
    const registered = [];
    const ctx = {
      tools: {
        register(id, tool) {
          registered.push([id, tool]);
        },
      },
    };
    apply(ctx, { workspaceRoot: workspace, skillsRoot: "skills" });
    assert.equal(registered.length, 1);
    assert.equal(registered[0][0], "skill-helper");
    assert.equal(typeof registered[0][1].handler, "function");
  });
});
