# 贡献指南（Contributing）

感谢你愿意为这个项目付出时间。本文档说明如何参与贡献。

## 目录

- [开始之前](#开始之前)
- [开发环境](#开发环境)
- [提交规范](#提交规范)
- [分支命名](#分支命名)
- [Pull Request 指南](#pull-request-指南)
- [报告 Bug](#报告-bug)
- [代码风格](#代码风格)
- [安全相关](#安全相关)

---

## 开始之前

### 我需要做什么准备？

- **一个 GitHub 账号**
- **Node.js 18 或更高版本**（[下载](https://nodejs.org)）
- **Python 3**（仅在需要重新打包分发版时需要，见 [打包](#打包)）

### 贡献前请先确认

1. **搜索已有 Issue** —— 你的问题或功能可能已经有人在做。
2. **认领或新建 Issue** —— 较大的改动请先开 Issue 讨论方向，避免白做。
3. **确认改动范围** —— 本项目定位是**局域网下载助手**。与「下载任务管理」无关的
   改动（例如云端中转、小米账号登录）不在本仓库范围内。

> ⚠️ **不要提交到 `main` 分支。** `main` 是受保护分支，所有改动都应通过
> Pull Request 合入。

---

## 开发环境

```bash
# 克隆仓库
git clone https://github.com/<你的用户名>/<仓库名>.git
cd <仓库名>

# 直接启动（零依赖，无需 npm install）
node server.js
```

启动后访问 `http://localhost:7788`。

**本项目运行时零第三方依赖**，只使用 Node.js 内置模块：
`http` / `fs` / `os` / `path` / `crypto`。
这意味着**不需要 `npm install`，也没有 `package.json`** —— 这是刻意的设计，
目的是让用户拿到分发包就能直接运行，不承担供应链风险。

如果你新增了第三方依赖，请在 PR 里**明确说明理由**，维护者会评估是否接受。

### 目录结构

```
├── server.js         后端服务：路由识别、stok 提取、任务管理、下载任务、登录代理
├── router-login.js   小米后台加密登录（管理密码 → stok）
├── lanip.js          辅助脚本：打印本机局域网 IP
├── node-probe.js     辅助脚本：探测 Node 运行时的版本与架构
├── start.bat         双击启动（Windows，刻意纯 ASCII）
├── stop.bat          双击停止服务
├── pack.py           打包脚本（生成可分发的 ZIP）
├── public/           前端（index.html / app.js / style.css）
├── docs/
│   └── 开发文档.md     技术细节、接口码表、排障对照表
└── README.md         使用说明
```

### 本地开发提示

- **不要把 `logs/` 提交上去** —— 日志里含有你的路由器地址、名称等环境信息。
  `.gitignore` 已排除，但你提交前仍应确认一次。
- **不要提交 `dist/` 与 `runtime/`** —— 内置运行时约 87 MB，应走 Releases。
- 改 `start.bat` 时**必须保持纯 ASCII**。cmd 按系统代码页解析批处理，
  UTF-8 中文字符会乱码并破坏括号配对（会导致 `echo 1)` 里的 `)` 被当成块结束符）。
  中文提示请由 Node.js 侧输出。
- 前端日志行使用 `.log-line` 作为类名，改样式时注意对应。

---

## 提交规范

本项目采用 [Conventional Commits](https://www.conventionalcommits.org/) 风格。

```
<type>(<scope>): <subject>

<body>

<footer>
```

### type

| type | 用途 |
|---|---|
| `feat` | 新功能 |
| `fix` | 缺陷修复 |
| `docs` | 文档改动 |
| `style` | 格式调整（不影响逻辑） |
| `refactor` | 重构 |
| `perf` | 性能优化 |
| `test` | 测试 |
| `build` | 构建 / 打包相关 |
| `chore` | 杂项（依赖、脚本等） |

### scope（可选）

`server` / `router-login` / `ui` / `start-bat` / `pack` / `docs`

### 示例

```
feat(ui): 新增「测试该 stok」按钮

新增一个按钮，用户点击后立刻校验当前 stok 是否还有效，
并在结果区显示机型、名称与耗时，避免提交任务时才遇到 401。

Closes #42
```

```
fix(start-bat): 端口占用分支改用 goto 避免变量提前展开

块内 %PORT_BUSY% 会被展开成字面量名。改用 goto 标签把分支
移出括号块后，变量在块外展开即为正确值。
```

### 约定

- 提交信息用**中文或英文均可**，但请保持**同一仓库内风格一致**。
- 标题行不超过 72 字符。
- 一个提交只做一件事。不要把「顺手改的格式」和「功能改动」混在一起。

---

## 分支命名

```
<类型>/<简短描述>
```

例如：

```
feat/stok-test-button
fix/start-bat-port-busy
docs/update-readme
```

类型前缀与 Commit type 保持一致（`feat` / `fix` / `docs` / `chore` / `refactor` / `perf` / `test` / `build`）。

**不要使用** `main` / `master` / `develop` / `release` 等保留名称作为分支名。

---

## Pull Request 指南

1. **从 `main` 切出新分支**：
   ```bash
   git checkout -b feat/your-feature
   ```
2. **只提交与本 PR 相关的改动**。提交前检查：
   ```bash
   git status              # 确认没有 logs/ dist/ runtime/ 被加进来
   git diff                # 逐行确认没有敏感信息
   ```
3. **推送并创建 PR**：
   ```bash
   git push -u origin feat/your-feature
   ```
4. **填写 PR 描述**，说明：
   - 这次改了什么、为什么改
   - 怎么验证的（贴关键日志或截图）
   - 是否改变了用户可见行为（尤其是 `start.bat`、接口参数、日志格式）
5. 如果关联了 Issue，用 `Closes #123` 让 GitHub 自动关闭。

### PR 描述模板

```markdown
## 变更内容
<!-- 简述改了什么 -->

## 原因
<!-- 关联的 Issue，或说明动机 -->

## 验证方式
<!-- 你实际做了什么来确认它能工作 -->

## 影响范围
<!-- [ ] 无用户可见变化
     [ ] 仅 UI 变化
     [ ] 改变了 API 参数或接口行为
     [ ] 改变了 start.bat / 打包流程 -->

## Checklist
- [ ] 没有提交 logs/ dist/ runtime/ 等产物
- [ ] 没有硬编码任何真实 IP、MAC、stok 或密码
- [ ] 新增代码通过语法检查（node --check）
- [ ] 修改过的代码在 Windows 上实际跑过
```

---

## 报告 Bug

请新建 Issue，并尽量提供以下信息：

- **工具版本**（Release 标签或 commit）
- **操作系统**（如 Windows 11 家庭版 23H2）
- **路由器型号与固件版本**（页面顶部会显示）
- **复现步骤**
- **期望结果 vs 实际结果**
- **日志片段** —— 页面底部「运行日志」卡片可以复制或导出。
  **提交前请检查其中是否含有你的真实网络信息**，必要时打码。

---

## 代码风格

- **JavaScript**：2 空格缩进，`'use strict';` 开头，CommonJS `require`。
- **注释用中文**，与现有代码风格保持一致。
- **函数与变量用 `camelCase`，常量用 `UPPER_SNAKE_CASE`。**
- **不要引入新的运行时依赖**，除非在 PR 中说明理由并获得维护者同意。
- **不要在代码里硬编码任何真实环境信息**：IP、MAC、stok、密码、路由器名称一律不得写死。
  确需默认值时，使用社区通用的占位值（如小米出厂默认网关 `192.168.31.1`）。
- **日志绝不记录敏感值**：stok 只记前 8 位 + 后 4 位，密码只记长度。

---

## 打包

仅在需要发布新版本时执行。**分发包走 GitHub Releases，不进版本库。**

```bash
# 两版一起打，并自动校验两版内容一致
python pack.py --both

# 只打自包含版（内置 Node 运行时，约 32 MB）
python pack.py

# 只打轻量版（需目标设备自备 Node 18+，约 60 KB）
python pack.py --lite
```

> ⚠️ **务必用 `--both` 一次打出两版。** 分别打包容易出现「一版新、一版旧」
> （历史上曾发生 Lite 版残留旧 `start.bat` 的问题）。`--both` 会逐文件比对
> SHA-256，确认除 `runtime/` 外完全一致。

打包脚本用 Python `zipfile` 并显式写入 UTF-8 文件名标记（`flag_bits |= 0x800`），
否则 Windows 内置「压缩为 ZIP 文件」在中文名上会乱码。

---

## 安全相关

**请勿通过公开 Issue 报告安全漏洞。** 请按 [SECURITY.md](SECURITY.md)
说明的私密渠道提交。

---

## 行为准则

参与本项目即表示你同意遵守 [行为准则](CODE_OF_CONDUCT.md)。
