# SocialForge 社交媒体生产引擎

## 这是什么

SocialForge 把一份月度社交媒体内容日历变成可以直接发布的帖子，同时让品牌照片保持像素级保真：日历解析、素材匹配、围绕原始素材生成图像与视频、逐平台文案适配与合规检查、审阅图库，以及带清单与 C2PA 来源信息的交付包。

本包通过 `ctx.skills.register` 发布插件的 21 项技能，并通过 `ctx.tools.register` 发布两只工具：`deliverables-ui` 与 `skill-helper`。

## 安装

```bash
agh package add agh-socialforge
```

需要 Node.js 20 或更高版本。创意生成、图库渲染与来源签名使用 Python 3.11 与插件 setup 技能安装的脚本依赖；本包的两只工具运行在 Node.js 运行时上。

## 配置

| 配置项 | 默认值 | 作用 |
|---|---|---|
| `SOCIALFORGE_WORKSPACE` | `~/socialforge-workspace` | 品牌与月份目录的根 |
| 月份目录 | `<工作区>/<品牌>/<YYYY-MM>/` | 存放 `review/`、`delivery/` 与生成的 `deliverables/` |
| `GOOGLE_APPLICATION_CREDENTIALS` | 未设置 | Vertex AI 图像生成使用的服务账号 JSON 密钥 |
| `WAVESPEED_API_KEY` | 未设置 | 视频生成使用的 WaveSpeed 密钥 |

## 获取 API Key / 登录

图像与视频生成使用你自己连接的供应商凭据，两条路径：

- 图像走 Vertex AI：由管理员创建服务账号，下载 JSON 密钥文件，把 `GOOGLE_APPLICATION_CREDENTIALS` 指向该文件。
- 视频走 WaveSpeed：在 WaveSpeed 控制台创建密钥，设置 `WAVESPEED_API_KEY`。

密钥在运行时从环境变量读取，不会进入工作区目录。

## 使用

直接用日常语言提问，或按名字调用工具。

| 调用 | 作用 |
|---|---|
| `deliverables-ui({ brand, month })` | 把当月的审阅图库、交付文件与清单渲染成一份网页，返回路径与链接 |
| `skill-helper({ request })` | 按自然语言请求给插件技能打分排序，返回最匹配的几项 |
| `skill-helper({ list: true })` | 列出插件发布的全部技能 |

最常用的技能：`parse-calendar` 解析日历，`match-assets` 匹配品牌素材，`compose-creative` 合成创意，`adapt-copy` 逐平台改写文案，`create-previews` 生成预览，`finalize-month` 打包交付。

## 权限与安全

- 两只工具读取工作区目录，只写入 `<月份目录>/deliverables/`。
- 付费生成先报价、后生成，报价未确认时不调用供应商。
- 密钥只存在于环境变量中，工具不写入密钥。
- 品牌原始素材只读取用于合成，保持原样。

## 故障排查

- **找不到月份目录。** 核对 `SOCIALFORGE_WORKSPACE`、品牌目录名与 `YYYY-MM` 月份名；返回结果里的 `tried` 会列出尝试过的全部路径。
- **交付页看起来是空的。** 确认 `review/` 里有图片、`delivery/` 里有文件，然后再跑一次工具。
- **请求没有落到对的技能上。** 先跑 `skill-helper({ list: true })` 看技能名，再按名字调用匹配到的技能。
