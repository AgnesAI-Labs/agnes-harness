/**
 * capability: tool:skill-helper
 *
 * 1. 能力名：tool:skill-helper
 * 2. 它做什么：按技能目录名返回 harness 技能的 SKILL.md front matter、随包 markdown 文件清单与正文；
 *    或按技能名加相对引用路径返回该技能目录内单个引用文件的文本。只读，路径限制在解析后的技能目录内，返回体积有上限。
 * 3. 源码里的调用形态：
 *      ctx.tools.register("skill-helper", { id, description, inputSchema, handler });
 *    其它包消费形态：const tool = ctx.tools.get("skill-helper"); await tool.handler({ skill: "mstar-artifacts" });
 * 4. 为什么现有插件面替代不了：AGH 的插件面只允许包把**自己的**工具挂到 ctx.tools 上，宿主侧没有技能语料的枚举与读取通道；
 *    morning-star 的 skills/ 采用 SKILL.md 加 references/ 渐进披露，社区包既读不到安装目录之外的语料，也不可能为每个技能各注册一个工具；
 *    cordis.patch.yml 是源侧补丁，只作用于构建期宿主源码，装进 AGH 的社区包拿不到它，因此也无法替代。
 */
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

export const name = "skill-helper";
export const inject = ["tools"];

const CAPABILITY = "tool:skill-helper";
const SKILL_FILE = "SKILL.md";
const DEFAULT_MAX_BYTES = 262144;
const MAX_LISTED_FILES = 200;
const MAX_DEPTH = 3;
const DEFAULT_ROOTS = ["skills", path.join(".agh", "skills")];
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

class SkillHelperError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SkillHelperError";
    this.code = code;
  }
}

function withinRoot(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveSkillRoots(ctx, options = {}) {
  const configured = options.skillsRoot ?? ctx?.config?.skillsRoot ?? ctx?.config?.skillHelper?.skillsRoot;
  const base = options.workspaceRoot ?? ctx?.workspace?.root ?? ctx?.config?.workspaceRoot ?? process.cwd();
  const list = configured === undefined ? DEFAULT_ROOTS : Array.isArray(configured) ? configured : [configured];
  return list
    .filter((entry) => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => path.resolve(base, entry));
}

function parseFrontmatter(raw) {
  const match = FRONTMATTER.exec(raw);
  if (!match) return { frontmatter: {}, body: raw };
  const frontmatter = {};
  for (const line of match[1].split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at <= 0) continue;
    const key = line.slice(0, at).trim();
    let value = line.slice(at + 1).trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    if (key) frontmatter[key] = value;
  }
  return { frontmatter, body: raw.slice(match[0].length) };
}

async function listMarkdown(root, dir, depth = 0, out = []) {
  if (depth > MAX_DEPTH || out.length >= MAX_LISTED_FILES) return out;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  const sorted = entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of sorted) {
    if (out.length >= MAX_LISTED_FILES) break;
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await listMarkdown(root, full, depth + 1, out);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      out.push(path.relative(root, full).split(path.sep).join("/"));
    }
  }
  return out;
}

async function findSkillRoot(roots, skill) {
  for (const root of roots) {
    try {
      const info = await stat(path.join(root, skill, SKILL_FILE));
      if (info.isFile()) return root;
    } catch {
      // 该根下没有这个技能，继续找下一个根
    }
  }
  return null;
}

async function readCapped(target, maxBytes) {
  const info = await stat(target);
  if (!info.isFile()) throw new SkillHelperError("not-a-file", "not a regular file");
  if (info.size > maxBytes) {
    throw new SkillHelperError("file-too-large", "file is " + info.size + " bytes, limit is " + maxBytes);
  }
  return readFile(target, "utf8");
}

async function confine(dir, target) {
  if (!withinRoot(dir, target)) {
    throw new SkillHelperError("path-outside-skill", "refusing to read a path outside the skill directory");
  }
  let realTarget;
  try {
    realTarget = await realpath(target);
  } catch {
    throw new SkillHelperError("reference-not-found", "the requested reference file does not exist");
  }
  const realDir = await realpath(dir);
  if (!withinRoot(realDir, realTarget)) {
    throw new SkillHelperError("path-outside-skill", "refusing to follow a link outside the skill directory");
  }
}

async function runTool(input, roots, limits) {
  const skill = typeof input?.skill === "string" ? input.skill.trim() : "";
  if (!skill) throw new SkillHelperError("invalid-input", "`skill` must be a non-empty string");
  if (skill === "." || skill === ".." || skill.includes("/") || skill.includes("\\")) {
    throw new SkillHelperError("invalid-skill-name", "`skill` must be a single directory name");
  }
  const root = await findSkillRoot(roots, skill);
  if (!root) {
    throw new SkillHelperError("skill-not-found", "no skill named " + skill + " under " + roots.join(", "));
  }
  const dir = path.join(root, skill);
  const reference = typeof input?.reference === "string" ? input.reference.trim() : "";
  if (!reference) {
    const raw = await readCapped(path.join(dir, SKILL_FILE), limits.maxBytes);
    const parsed = parseFrontmatter(raw);
    return {
      ok: true,
      capability: CAPABILITY,
      skill,
      root,
      files: await listMarkdown(dir, dir),
      frontmatter: parsed.frontmatter,
      content: parsed.body,
    };
  }
  if (path.isAbsolute(reference)) {
    throw new SkillHelperError("path-outside-skill", "reference must be relative to the skill directory");
  }
  const target = path.resolve(dir, reference);
  await confine(dir, target);
  const content = await readCapped(target, limits.maxBytes);
  return {
    ok: true,
    capability: CAPABILITY,
    skill,
    root,
    path: path.relative(dir, target).split(path.sep).join("/"),
    content,
  };
}

const DESCRIPTION =
  "Read a harness skill: with only `skill`, return its SKILL.md front matter and the markdown files it ships; " +
  "with `skill` plus `reference`, return that reference file's text. Read-only; every path stays inside the resolved skill directory.";

const INPUT_SCHEMA = {
  type: "object",
  properties: {
    skill: { type: "string", minLength: 1, description: "Skill directory name, e.g. `mstar-artifacts`." },
    reference: {
      type: "string",
      description: "Optional path relative to the skill directory, e.g. `references/plan-files-and-reports.md`.",
    },
  },
  required: ["skill"],
  additionalProperties: false,
};

export function createSkillHelper(options = {}) {
  const roots = resolveSkillRoots(options.ctx, options);
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_BYTES;
  const limits = { maxBytes };
  return {
    id: "skill-helper",
    description: DESCRIPTION,
    inputSchema: INPUT_SCHEMA,
    async handler(input) {
      try {
        return await runTool(input, roots, limits);
      } catch (error) {
        if (error instanceof SkillHelperError) {
          return { ok: false, capability: CAPABILITY, code: error.code, message: error.message };
        }
        throw error;
      }
    },
  };
}

export function apply(ctx, options = {}) {
  const tool = createSkillHelper({ ...options, ctx });
  ctx.tools.register(tool.id, tool);
  return tool;
}
