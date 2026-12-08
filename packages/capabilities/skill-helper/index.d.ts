export declare const name: string;
export declare const inject: readonly string[];

export interface SkillHelperOptions {
  skillsRoot?: string | string[];
  workspaceRoot?: string;
  maxBytes?: number;
}

export interface SkillHelperInput {
  skill: string;
  reference?: string;
}

export interface SkillHelperIndexResult {
  ok: true;
  capability: "tool:skill-helper";
  skill: string;
  root: string;
  files: string[];
  frontmatter: Record<string, string>;
  content: string;
}

export interface SkillHelperReferenceResult {
  ok: true;
  capability: "tool:skill-helper";
  skill: string;
  root: string;
  path: string;
  content: string;
}

export interface SkillHelperFailure {
  ok: false;
  capability: "tool:skill-helper";
  code:
    | "invalid-input"
    | "invalid-skill-name"
    | "skill-not-found"
    | "path-outside-skill"
    | "reference-not-found"
    | "file-too-large"
    | "not-a-file";
  message: string;
}

export type SkillHelperResult = SkillHelperIndexResult | SkillHelperReferenceResult | SkillHelperFailure;

export interface SkillHelperTool {
  id: "skill-helper";
  description: string;
  inputSchema: Record<string, unknown>;
  handler(input: SkillHelperInput): Promise<SkillHelperResult>;
}

export interface ToolRegistryLike {
  register(id: string, tool: SkillHelperTool): void;
}

export declare function createSkillHelper(options?: SkillHelperOptions & { ctx?: unknown }): SkillHelperTool;
export declare function apply(ctx: { tools: ToolRegistryLike }, options?: SkillHelperOptions): SkillHelperTool;
