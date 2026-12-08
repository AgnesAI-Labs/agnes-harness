# 技能助手

## 这是什么

`skill-helper` 是一项 harness 能力，注册一个只读工具，工具 id 为 `skill-helper`。

- 只给 `skill`：返回该技能 `SKILL.md` 的 front matter、该技能随包的 markdown 文件清单，以及文档正文。
- 给 `skill` 和 `reference`：返回该技能目录内单个引用文件的文本。

所有路径都按配置的技能根解析，读取范围限制在解析后的技能目录内，并受体积上限约束。

## 安装

```bash
agh package add @agh/capability-skill-helper
```

包在 `agnes.plugins` 里声明插件入口，AGH Harness 工作台加载该包时把 `skill-helper` 注册到 `ctx.tools`。入口声明了 `inject: ["tools"]`，因此从别的包以脚本方式调用时会等 `tools` 服务可用后再读取该工具。

## 配置

| 键 | 类型 | 默认值 | 含义 |
| --- | --- | --- | --- |
| `skillsRoot` | 字符串或字符串数组 | `skills`、`.agh/skills` | 查找技能目录的位置；相对值按 `workspaceRoot` 解析。 |
| `workspaceRoot` | 字符串 | 工作台工作区根目录 | 相对技能根的基准目录。 |
| `maxBytes` | 数字 | `262144` | 单次返回的文件体积上限。 |

可在工作台的包配置里设置，也可以在自行加载入口时通过 `apply(ctx, options)` 传入。

## 使用

工具入参：

```json
{ "skill": "mstar-artifacts", "reference": "references/plan-files-and-reports.md" }
```

索引结果：

```json
{
  "ok": true,
  "capability": "tool:skill-helper",
  "skill": "mstar-artifacts",
  "root": "/workspace/skills",
  "files": ["SKILL.md", "references/plan-files-and-reports.md"],
  "frontmatter": { "name": "mstar-artifacts", "description": "Plan files and reports." },
  "content": "# mstar-artifacts"
}
```

引用结果给出 `path`，不含 `files` 与 `frontmatter`。拒绝时返回 `{ "ok": false, "code": "...", "message": "..." }`。

在其它包里以代码调用：

```js
const tool = ctx.tools.get("skill-helper");
const index = await tool.handler({ skill: "mstar-artifacts" });
```

## 权限与安全

- 只读：工具只打开文件，不写、不移动、不删除。
- 范围限制：绝对路径的引用一律拒绝，含 `..` 的引用一律拒绝，解析后的真实路径必须落在真实的技能目录内。
- 体积：超过 `maxBytes` 的文件以 `file-too-large` 拒绝，而不是截断后返回。
- 不访问网络，不处理凭据。

## 故障排查

- `skill-not-found` - 没有配置的技能根包含 `<skill>/SKILL.md`，检查 `skillsRoot`。
- `invalid-skill-name` - `skill` 必须是单个目录名，不能是路径。
- `path-outside-skill` - 引用逃出了技能目录，直接逃出或经链接逃出都算。
- `reference-not-found` - 引用路径在技能目录内不存在。
- `file-too-large` - 调大 `maxBytes`，或改读更小的引用文件。
- 工具 id 不存在 - 包未加载，或入口应用时 `tools` 服务尚不可用。
