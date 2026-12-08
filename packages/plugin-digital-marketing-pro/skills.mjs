// 现有能力面：把随包的 skills/ 目录逐个登记给宿主，复用 ctx.skills.register。
// 调用形态：await ctx.skills.register({ id, dir })。
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = join(HERE, "skills");

export async function registerSkills(ctx) {
  let entries;
  try {
    entries = await readdir(SKILLS_DIR, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    await ctx.skills.register({
      id: entry.name,
      dir: join(SKILLS_DIR, entry.name),
    });
  }
}
