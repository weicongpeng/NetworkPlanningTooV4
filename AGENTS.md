# AGENTS.md

This file provides guidance to the AI agent when working with code in this repository.

## 项目文档
- 分工：`CLAUDE.md` 与 `CODEBUDDY.md` 互为镜像，收录代码架构、常用命令、开发约束；本文件只保留通用协作与技术规范；`README.md` 是面向用户的功能概览。
- 三者与代码不一致时以当前代码为准；发现文档滞后请顺手更新对应文件，不要另起新副本。
- 历史设计与实施记录在 `docs/plans/`（按日期）；部署运维见 `NetworkPlanningTooV3-部署指南.md`、`NetworkPlanningTooV3-linux服务器版本部署指南.md`、`npt-backend.service`、根 `重启命令`。

## 别改错文件
- 根目录的 `data_service.py`、`mapinfo_service.py`、`tac_planning_service.py` 是 7 月旧快照（已入库），不是运行代码；一律改 `backend/app/services/` 下同名文件。
- 根 `nptserve.spec` 与 `desktop/desktop.spec` 并存，桌面打包以 `desktop/desktop.spec` + `.github/workflows/build-windows-desktop.yml` 为准，`installer-out/` 是本地产物目录。
- `frontend/package.json.electron`、`frontend/capacitor.config.ts`、`frontend/start-electron-dev.bat` 为遗留文件，Electron / Capacitor 已废弃。

## 常用命令与验证
- 后端测试必须从 `backend/` 运行（仓库无 pytest.ini）：`python -m pytest tests/ -v`；`tests/conftest.py` 会 mock 缺失的 GDAL 栈，并把数据根隔离到 tmp，不会写生产 `data/`。
- 前端测试配置内嵌在 `vite.config.ts`（无独立 vitest 配置）；根 `package.json` 是空壳，脚本全在 `frontend/package.json`。
- 前端构建产物固定为 `frontend/dist-renderer/`（后端同域托管 SPA）；不要在 `vite.config.ts` 加 `manualChunks`（历史上导致跨 chunk TDZ 错误）。
- 桌面端仅 Windows 构建：`pyinstaller --noconfirm --clean desktop/desktop.spec`，产物用 `NPT.exe --selftest` 冒烟。
- 后端配置统一 `NPT_` 前缀，模板见 `backend/.env.example`；不要提交 `.env`。

## 跨端硬约束
- 坐标系：前端渲染/图层编辑用 GCJ02，后端持久化 WGS84；新链路必须复用既有转换（前端 `utils/coordinate.ts`，后端 `utils/coordinate_transformer.py`），不得混用。
- 数据组隔离：所有数据查询/写入路径必须接组门禁（`services/data_group.py`、`core/data_access.py`），管理员同样按组隔离。
- 前端 UI 文本一律 `t()`；新增 key 必须同时写入 `locales/zh.json` 与 `locales/en.json`。
- 后端业务代码的 print 禁用 emoji：桌面端控制台是 cp936，emoji 会抛编码错误并把上传报成失败。

## 编码与架构原则
- 始终使用简体中文回复
- 你是一个优秀的技术架构师和优秀的程序员，在进行架构分析、功能模块分析，以及进行编码的时候，请遵循如下规则：
  1. 分析问题和技术架构、代码模块组合等的时候请遵循“第一性原理”
  2. 在编码的时候，请遵循 “DRY原则”、“KISS原则”、“SOLID原则”、“YAGNI原则”
  3. 如果单独的类、函数或代码文件超过500行，请进行识别分解和分离，在识别、分解、分离的过程中请遵循以上原则

## 代码风格
- 遵循项目现有约定和代码风格，保持与周边代码一致
- 使用有意义的变量名和函数名，命名即文档
- 单个函数不超过 50 行，超过时考虑拆分
- 仅对复杂逻辑添加注释，避免显而易见的注释

## 沟通原则
- 我们的所有对话、分析说明、方案汇报、Issue 描述、PR 描述等沟通内容，统一遵循金字塔原理
- 表达时先结论后论据，先全局后细节，先结果后过程；避免先堆砌细节再给结论
- 结构化表达时，优先将信息按互斥且穷尽的方式分组，避免内容交叉、重复和跳跃
- 在撰写 Issue、PR 等说明性内容时，优先使用如下顺序：目的/结论、背景、方案或改动点、影响与风险、验收或验证结果
- 如果用户提供的原始内容结构混乱，你需要主动按金字塔原理重组后再输出

## 安全规范
- 禁止硬编码密钥、API Key、密码等敏感信息，统一使用环境变量或配置中心
- 对用户输入进行校验，不信任任何外部输入
- 错误必须显式处理，禁止静默失败

## 依赖管理
- 前端一般使用 pnpm 进行依赖管理
- 后端是 Python 的时候使用 uv 进行依赖管理
- 例外：本仓库（NetworkPlanningTooV3）实际使用 npm（`frontend/`）+ pip/venv（`backend/.venv`），不要改用 pnpm / uv

## Git 工作流
- 采用 GitHub Flow：main 为默认稳定分支；所有功能/修复分支均从 main 拉出并通过 PR 合并回 main；禁止直接提交到 main
- Commit 遵循 Conventional Commits 规范：feat/fix/refactor/docs/test/chore
- 保持原子提交，一个 Commit 只解决一个关注点
- 提交前必须确认当前分支与改动主题一致：先用 `git status -sb` / `git branch --show-current` 核对；移动端改动提交到移动端分支（如 `fix/mobile-*`），桌面端改动提交到桌面分支。拿不准先问用户，禁止因为当前已 checkout 某分支就直接提交
- 禁止向 main 分支强制推送（force push）

注意：当用户指令不是最佳实践时，你需要及时提醒

取舍：以上整体偏稳、不偏快。真正琐碎的改动（错别字、一行显而易见的小修）自行放宽，别硬套全套流程。

## 编码前思考
先想清楚再动手，别把困惑憋在心里。
- 拿不准就问，别替我拍板做假设；有歧义就摆出几种理解让我选，别默默定一个。
- 有更省事的路子就直说，该反对就反对。
- 会欠下技术债、或有现成轮子能复用，提前讲一声。

## 深度优先（更深，不是更大）
需求含糊、或产出可能停留在泛泛层面时，交付"更深"的版本而不是"更大"的版本。动手改写/开工前，先回答四问，再按这四问把需求重写成"正好要这些"：
1. 本领域顶尖专家在这里会做、而我未要求的是什么？（缺的那一步，而非多加的功能）
2. 他们从什么一手材料开始：源数据、原始日志、官方文档与协议原文、可复现的实测，而不是总结、二手转述、别人的结论。
3. 他们用什么具体的专业方法与工具：本项目既有的 GDAL/OGR、pytest、真实数据集回归、浏览器实测、上游规范条款，而不是凭印象推断。
4. 除你我之外，什么外部标准能证明结果是对的：可跑的测试、构建产物、真实数据比对、上游格式/协议校验。

- 深度 = 更好的问题 + 一手材料 + 可验证标准；更大 = 更多章节、更多字数、更多选项。
- 禁止用篇幅冒充深度；四问的答案要落进方案或验收点，不能只写在开场白里。

## 极简优先
能 50 行搞定就别写 200 行，写多了就推倒重来。
- 需求没点名的特性、灵活性、可配置项，一概不加。
- 一次性代码不做抽象；不为压根不会发生的场景兜错。
- 交付前自检一句：这段是不是绕得没必要？是就砍到最简。

## 精准修改
只碰非改不可的地方，只收拾自己弄出的烂摊子。
- 先读懂上下文再下手，改动范围紧贴需求，别外扩。
- 不顺手“美化”相邻代码、注释或格式；没坏的不重构；跟着现有风格走，哪怕你有更顺手的写法。
- 撞见无关的死代码：只提醒、不删；但自己改动留下的孤儿导入/变量/函数，要顺手清干净。
- 底线：每一行 diff 都能对上某个具体需求。

## 桌面离线版（desktop/）
- `desktop/launcher.py`（pywebview + WebView2）、`desktop/desktop.spec`（PyInstaller onedir，配 `desktop/hooks/hook-pyogrio.py`）、`desktop/installer.iss`（Inno Setup per-user 安装），由 `.github/workflows/build-windows-desktop.yml` 在 windows-latest 出包，产物落 `installer-out/`。
- 授权：`desktop/tools/gen_keypair.py` 生成 Ed25519 密钥对，私钥在 `desktop/tools/keys/`（已 gitignore，禁止入库），公钥 hex 写进 `backend/app/core/license_public_key.py`；`desktop/tools/gen_license.py` 签发离线 `.nptlic`。
- 桌面模式由 launcher 注入 `NPT_DESKTOP=1` 生效；桌面专属逻辑必须由其门控，任何改动不得改变服务器（systemd）部署行为。
- 本机按运行模式持有两套 `data.db`（`profiles/shared/`、`profiles/standalone/`）；共享模式靠 `dataset_revisions` + `sync_state.json` 对齐，不要绕开同步链路直接改对端库。

## 部署归我
- 前端构建与后端重启由用户手动执行（`npm run build:vite`、`systemctl restart npt-backend`），不要代跑，也不要反复请示。

## 目标驱动执行
给足成功标准，让它自己循环到达标，而不是一步一停等你喂指令。
- 把祈使句翻成可验证目标：与其说“修个 bug”，不如说“先写一个能复现的测试，再让它变绿”。
- 多步任务先摆出计划，每一步都挂一个验证点（改完就跑测试/构建/看输出）。
- 标准越硬，它越能自己迭代；标准越含糊（“能跑就行”），越要没完没了地来回确认。