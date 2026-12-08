// AGH plugin entry for Digital Marketing Pro.
// Wires the existing skill surface (ctx.skills.register) and the skill-helper tool (ctx.tools.register).
import { registerSkills } from "./skills.mjs";
import { registerSkillHelper } from "./skill-helper.mjs";

export async function register(ctx) {
  await registerSkills(ctx);
  await registerSkillHelper(ctx);
}

export default register;
