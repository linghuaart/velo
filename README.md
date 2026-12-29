<div align="center">
  <img src="cardinal/app-icon.png" alt="Velo App Icon" width="116" height="116">
  <h1>Velo</h1>
  <p><strong>面向 macOS 的毫秒级本地文件搜索工具 · 千万级文件瞬间直达，零门槛上手</strong></p>
  <p>
    <a href="https://velo.aiac.app">
      <img src="https://img.shields.io/badge/官网-velo.aiac.app-E24A24?style=flat-square&logo=safari&logoColor=white" alt="Velo 官网">
    </a>
    <a href="https://github.com/linghuaart/velo/releases/download/v1.3.0/Velo_1.3.0_aarch64.dmg">
      <img src="https://img.shields.io/badge/下载-Velo%20v1.3.0%20DMG%20(9.3MB)-2563EB?style=flat-square&logo=apple&logoColor=white" alt="下载 Velo v1.3.0">
    </a>
    <img src="https://img.shields.io/badge/core-Rust%20%2B%20Tauri%20v2-111827?style=flat-square&logo=rust&logoColor=white" alt="Rust + Tauri v2">
    <img src="https://img.shields.io/badge/license-MIT-059669?style=flat-square&logo=opensourceinitiative&logoColor=white" alt="MIT License">
  </p>
  <p>
    <a href="https://velo.aiac.app">官方网站</a> ·
    <a href="#实机界面一览">实机截图</a> ·
    <a href="#核心特点">核心特点</a> ·
    <a href="#实测性能">实测性能</a> ·
    <a href="#快速安装与权限引导">快速安装</a> ·
    <a href="#3-分钟上手使用教学">使用教学</a> ·
    <a href="#搜索语法速查">搜索语法</a> ·
    <a href="#关于作者与支持">关于作者与打赏</a>
  </p>
</div>

---

> **为什么做 Velo？**
> macOS 自带的 Spotlight 在千万级文件下经常漏搜、慢半拍，且对微信/飞书深层目录、中文拼音和开发者多仓库非常不友好。
> **Velo** 基于优秀的开源内核 [Cardinal](https://github.com/cardisoft/cardinal) 深度重构与迭代，全面聚焦**极致本地搜索体验**：更快的核心索引引擎、零学习成本的中文拼音与路径混搜、默认降噪排序、Spotlight 级极速浮窗、以及“搜完即用”的日常操作闭环。

---

## 实机界面一览

以下均为 **Velo v1.3.0** 在 **1,412 万已索引文件** Apple Silicon Mac 实机运行截图：

<p align="center">
  <img src="docs/screenshots/search-list.png" alt="Velo v1.3.0 千万文件毫秒检索、默认智能降噪与代码实时预览" width="100%">
  <sub>千万级全盘检索实测：1,412 万文件中定位 905 处 <code>App.tsx</code> 仅需 <strong>34 毫秒</strong>，自动降噪屏蔽 57 项构建缓存，行内显示彩色 Git 项目徽标与实时预览检查器</sub>
</p>

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <strong>Spotlight / Raycast 级极速浮窗（<code>⌘⇧M</code>）</strong><br><br>
      <img src="docs/screenshots/launcher-hud.png" alt="Velo 极速浮窗与跨路径混搜" width="100%"><br>
      <sub>空格隔开路径与文件名（如 <code>Code App.tsx</code>）零语法混搜，<code>⌘1–⌘9</code> 一键直达，按 <code>Tab</code> 展开工作台</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <strong>按 Git 项目自动聚合与分支徽标</strong><br><br>
      <img src="docs/screenshots/project-grouping.png" alt="Velo 按 Git 项目聚合视图" width="100%"><br>
      <sub>自动识别真实 <code>.git</code> 与 Worktree 分支，单项目一键「限定此项目」「终端」「复制路径」</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <strong>零延迟快捷首页（置顶收藏 + 微信/飞书直达）</strong><br><br>
      <img src="docs/screenshots/quick-home.png" alt="Velo 快捷首页、置顶收藏与智能预设" width="100%"><br>
      <sub>启动 0ms 卡顿，★ 置顶收藏 <code>⌘1</code> 瞬开，常用目录覆盖桌面、下载、微信、企业微信与飞书文件</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <strong>9 毫秒图片检索 + 原生「复制图片」直粘</strong><br><br>
      <img src="docs/screenshots/image-preview.png" alt="Velo 图片实时预览与一键复制图片本体" width="100%"><br>
      <sub>1,412 万文件中 <strong>9 毫秒</strong>锁定图片，一键以 macOS 原生图像写入剪贴板，<code>⌘V</code> 直发微信/飞书</sub>
    </td>
  </tr>
</table>

---

## 核心特点

| 能力维度 | Velo 的解决方案 |
| :--- | :--- |
| **⚡ 千万级文件毫秒检索** | 全新连续内存 `SlabArena` + 3-gram 倒排索引 + macOS APFS `getattrlistbulk` 批量扫描；1,065 万文件实机检索常规文件名仅 **~16ms**，启动与空查询零卡顿。 |
| **🎯 零门槛直觉搜索** | 无需背语法：直接支持 **中文全拼 / 首字母 / 混拼**（如 `ht` 命中 `合同`）、**跨目录+文件名无缝混搜**（如 `cardinal app` 定位仓库内文件）、**模糊容错匹配**（如 `pkgjson` 命中 `package.json`）。 |
| **🛡️ 默认纯净降噪模式** | 一键开关默认自动屏蔽 `node_modules`、`.git`、系统缓存与 `.app/Contents` 内部碎片（完整保留 App 本体及微信/企业微信/飞书文件），让第 1 条结果就是你真正要找的文件。 |
| **🚀 极速浮窗 × 完整工作台** | `⌘⇧Space` 呼出 Spotlight 风格**极速浮窗**（敲字 → `↓` → `↵` 打开即隐身，不打断工作流）；按 `Tab` 或 `⌘⇧M` 丝滑展开为**完整工作台**（筛选栏 + 实时预览检查器 + 列表/缩略图/项目分组三视图）。 |
| **📂 按 Git 项目分组 & 行内徽标** | 多仓库开发者神器：列表行内自带低饱和度项目徽标；一键切换「项目分组」自动识别真实 `.git` 与 Git Worktree 分支、自动折叠构建产物，支持单项目一键限定搜索或直达终端。 |
| **✨ 搜完即用的高频闭环** | 首页 **★ 星标置顶** + 最近打开统一 `⌘1–⌘9` 直达；**图片一键复制图像本体**（直接 `⌘V` 粘进微信/飞书发图）；状态栏零 I/O 实时统计命中目录数与体积；原生文件拖拽 & Quick Look 预览。 |
| **🔒 隐私优先 + 自动签名更新** | 100% 本地离线索引与检索，零账号、零遥测、零云端上传；内置基于 Ed25519 公钥验签的原生自动升级通道，新版本一键安全更新。 |

---

## 实测性能

所有数据均在同一台 Apple Silicon Mac 上通过 `cargo test --release` 实测采集，无任何估算或 mock。

### 1. 名称检索引擎（200,000 唯一文件名 `--release` 对比原 `BTreeSet`）

| 查询场景 | 原内核耗时 | Velo 新引擎耗时 | 实测提速 |
| :--- | :---: | :---: | :---: |
| 精确匹配 (`exact`) | `419.8 µs` | **`842 ns`** | **498.5×** |
| 不区分大小写子串 (`substr_ci("report")`) | `3.47 ms` | **`221.5 µs`** | **15.7×** |
| 3 字符高频子串 (`substr_ci("pkg")`) | `2.86 ms` | **`255.1 µs`** | **11.2×** |
| 前缀匹配 (`prefix_ci("invoice")`) | `1.12 ms` | **`294.7 µs`** | **3.8×** |
| 2 字符并行扫描 (`substr_ci("ts")`) | `3.21 ms` | **`1.07 ms`** | **3.0×** |

### 2. macOS APFS 目录扫描（`getattrlistbulk` 批量属性 vs 传统 `read_dir`）

| 扫描目标（含文件元数据） | 传统 `read_dir` | Velo `getattrlistbulk` | 实测提速 |
| :--- | :---: | :---: | :---: |
| 5,000 文件测试目录 | `5.51 ms` | **`2.07 ms`** | **2.66×** |
| `/System/Library/Frameworks` | `121.49 ms` | **`78.81 ms`** | **1.54×** |

> 实机千万级文件验证：本机 **14,126,427** 个索引节点下检索 `app-icon.png` 仅 **9 ms**，检索 `App.tsx`（905 条结果）仅 **34 ms**；首页空查询跳过全量 IPC 序列化，冷启动立即可用。

---

## 快速安装与权限引导

### 第一步：下载安装

1. 直接下载最新正式版：**[Velo_1.3.0_aarch64.dmg（9.3 MB · Apple Silicon）](https://github.com/linghuaart/velo/releases/download/v1.3.0/Velo_1.3.0_aarch64.dmg)**，或前往 [GitHub Releases](https://github.com/linghuaart/velo/releases) 与 [Velo 官网下载页](https://velo.aiac.app/download) 获取 SHA-256 校验值。
2. 双击打开 `.dmg`，将 **Velo** 拖入右侧 **Applications（应用程序）** 文件夹。

> **💡 首次打开遇到“已损坏 / 无法验证开发者”提示怎么办？**
> 本项目为个人免费开源软件，暂未购买 Apple 每年 $99 开发者公证签名。首次运行前在「终端」执行下面一行命令移除隔离属性即可正常打开：
> ```bash
> xattr -cr /Applications/Velo.app
> ```

### 第二步：零拦截即刻开搜 & 按需开启全盘权限

- **开箱即用**：首次启动 Velo **不会弹窗拦路**，自动进入「个人目录模式」，立即可检索桌面、文稿、下载等常用目录。
- **解锁全盘 & 微信/飞书文件（推荐）**：
  1. 点击顶部横幅右侧的 **「去开启全盘权限」**，再点 **「打开系统设置」**（已适配新版 macOS 直达「完全磁盘访问权限」页）。
  2. 直接把引导卡片上的 **`Velo.app` 图标拖进系统设置右侧列表**，打开开关（或点击 `+` 选中 `/Applications/Velo.app`）。
  3. 若系统弹出安全确认框，请点击左下角 **「绕过系统保护」** 并验证指纹/密码，重启 Velo 后即可自动全盘秒级建库。

---

## 3 分钟上手使用教学

### 场景 1：零语法直接搜（中文 / 拼音 / 跨目录 / 容错）
- **记不清全名**：直接敲拼音首字母 `ht` 找 `2026商务合同.pdf`，敲 `zc` 找 `资产清单.xlsx`。
- **记得目录和文件名片段**：直接敲 `cardinal app` 或 `微信 报价单`，无需输入 `in:`，Velo 自动跨父目录与文件名精准定位。
- **手快打漏字符**：敲 `pkgjson` 直接容错命中 `package.json`。

### 场景 2：Spotlight 级极速浮窗快搜
1. 按 **`⌘,`** 打开偏好设置 → **常规** → 开启 **「全局热键呼出时进入极速浮窗模式」**（也可随时按 **`⌘⇧M`** 手动切换）。
2. 在任何软件界面按下 **`⌘⇧Space`**，Velo 以紧凑浮窗居中唤起。
3. 敲入关键字 → 按 **`↓`** 选中 → 按 **`↵`** 直接打开文件（开启“打开后自动隐藏”即刻归隐，绝不打断思路）。
4. 需要做多条件筛选、缩略图浏览或看完整预览？按一下 **`Tab`** 瞬间展开为完整三栏工作台！

### 场景 3：秒找微信 / 企业微信 / 飞书里的图片并直接发给别人
1. 在首页快捷目录栏点击 **「微信文件」** / **「飞书文件」**，或点击筛选栏 **「图片」**（可切到 **缩略图网格视图** 一眼挑图）。
2. 单击选中图片，在右侧预览区点击 **「复制图片」**（或右键选 **「复制图片本体」**）。
3. 切回微信、飞书或文档直接 **`⌘V` 粘贴发送原图**，告别先定位再拖文件的繁琐。

### 场景 4：把高频文件与目录钉在首页
- 在搜索结果右键点击 **「置顶到首页」**，或在右侧预览面板顶栏点亮 **`★`**。
- 以后呼出 Velo 首页，常用文档、模板或核心目录永远排在最前，直接按 **`⌘1–⌘9`** 一键秒开。

### 场景 5：多仓库开发者按 Git 项目聚合视图
- 搜一个常见文件名（如 `App.tsx`、`Cargo.toml`、`README.md`），点击右上角视图栏第 3 个图标切换至 **「项目分组视图」**。
- Velo 自动探测真实 `.git` 目录与 **Git Worktree**，展示当前分支名、自动折叠 `node_modules` / `target` / `.next` / `dist` 等构建产物，并支持卡片头部一键 **「限定此项目」**、**「终端」** 或 **「复制路径」**。

---

## 搜索语法速查

除了零语法直觉搜索与可视化筛选栏，Velo 完整兼容 Everything 风格高级语法（也可点击搜索框右侧 `?` 随时查看并一键试用）：

| 语法示例 | 含义说明 |
| :--- | :--- |
| `report draft` | 空格表示 `AND`（同时包含两词；文件名不全含时自动触发跨目录+文件名混搜） |
| `*.pdf 合同` | 通配符 + 关键词组合 |
| `ext:png;jpg;webp` | 匹配多个扩展名（`;` 表示 `OR`） |
| `size:>100MB` | 筛选大于 100MB 的文件（支持 `KB` / `MB` / `GB` 及 `<`、`..` 区间） |
| `dm:today` / `dm:pastweek` | 按修改时间筛选（今天 / 近 7 天 / `dm:2026-12`） |
| `in:~/Downloads !dmg` | 限定目录范围，同时用 `!` 排除指定关键词或扩展名 |
| `*.md content:"支付宝"` | 在筛选后的文件正文中检索指定字符串 |
| `tag:重要;待办` | 按 macOS Finder 彩色标签检索 |
| `folder:` / `file:` / `doc:` / `video:` / `audio:` | 按文件大类快速过滤 |
| `/report` · `draft/` · `/report/` | 前缀匹配 · 后缀匹配 · 精确全名匹配 |
| `regex:^v[0-9]+\.dmg$` | 正则表达式匹配 |

---

## 高频快捷键

| 快捷键 | 功能说明 |
| :--- | :--- |
| **`⌘⇧Space`** | 全局呼出 / 隐藏 Velo（可在设置中自定义） |
| **`⌘⇧M`** | 在「极速浮窗」与「完整工作台」之间切换 |
| **`Tab`** | 浮窗模式下快速展开为完整工作台 |
| **`⌘K`** | 打开全局命令面板（全键盘执行文件操作、视图与主题切换） |
| **`⌘1` – `⌘9`** | 一键打开首页置顶/最近文件，或当前结果列表前 9 项 |
| **`Space`** | 原生 macOS Quick Look 快速查看选中文件 |
| **`↵ (Enter)`** | 打开当前选中文件（可配置代码文件默认用 Cursor / VS Code / Zed 打开） |
| **`⌘I`** | 显示 / 隐藏右侧实时预览检查器 |
| **`⌘R`** | 在 Finder（访达）中定位选中文件 |
| **`⌘C` / `⌘⇧C`** | 复制选中文件实体 / 复制完整路径 |
| **`⌘F`** | 聚焦搜索框（输入框内按 `↑/↓` 翻阅搜索历史） |
| **`⌘,`** | 打开偏好设置 |
| **`Esc`** | 隐藏 Velo 窗口（退居菜单栏常驻，零内存负担） |

---

## 从源码构建

### 环境要求
- macOS 12+（Apple Silicon 或 Intel）
- Rust 工具链（`rustup`，Workspace 采用 Rust 2024 edition）
- Node.js 18+ 与 npm
- Xcode Command Line Tools（`xcode-select --install`）

### 本地开发与打包

```bash
# 1. 克隆仓库
git clone https://github.com/linghuaart/velo.git
cd velo

# 2. 安装前端依赖
cd cardinal
npm install

# 3. 启动本地开发模式（Release 引擎性能）
npm run tauri dev -- --release --features dev

# 4. 打包 macOS 正式版 (.app & .dmg)
npm run tauri build
```

### 运行测试套件

```bash
# Rust 核心与桌面端测试（1,379+ 项）
cargo test --manifest-path cardinal/src-tauri/Cargo.toml
cargo test -p search-cache -p namepool -p fswalk

# 前端类型检查与 Vitest 单测（341+ 项）
cd cardinal
npm run typecheck
npm test
```

---

## 关于作者与支持

<table>
  <tr>
    <td width="130" align="center" valign="middle">
      <img src="cardinal/src/assets/author-avatar.webp" alt="Jason Avatar" width="96" height="96" style="border-radius: 50%;">
    </td>
    <td valign="middle">
      <h3>Jason（@waterxig）</h3>
      <p>独立开发者、效率工具控，专注打造快到无感、设计克制、拿来即用的原生桌面与效率产品。</p>
      <p>如果你有好点子、遇到 Bug，或者想交流独立产品与效率工作流，欢迎随时联系我：</p>
      <p>
        <a href="https://x.com/waterxig">
          <img src="https://img.shields.io/badge/X%20(Twitter)-%40waterxig-000000?style=flat-square&logo=x&logoColor=white" alt="X @waterxig">
        </a>
        &nbsp;
        <a href="https://github.com/linghuaart">
          <img src="https://img.shields.io/badge/GitHub-linghuaart-181717?style=flat-square&logo=github&logoColor=white" alt="GitHub linghuaart">
        </a>
      </p>
    </td>
  </tr>
</table>

### ☕ 联系交流 & 请作者喝杯咖啡

Velo 完全免费开源，无广告、无订阅、不上传任何本地隐私数据。如果它每天帮你节省了几分钟找文件的时间，欢迎扫码交流或请我喝杯咖啡，支持项目持续迭代！

<table>
  <tr>
    <td align="center" width="50%">
      <strong>💬 WhatsApp 交流联系</strong><br><br>
      <img src="cardinal/src/assets/contact-whatsapp.webp" alt="WhatsApp 联系二维码" width="168"><br>
      <sub>扫码添加 WhatsApp，反馈建议或交流合作</sub>
    </td>
    <td align="center" width="50%">
      <strong>☕ 支付宝打赏支持</strong><br><br>
      <img src="cardinal/src/assets/donate-alipay.png" alt="支付宝打赏二维码" width="168"><br>
      <sub>感谢每一份鼓励，让 Velo 越做越快、越好用</sub>
    </td>
  </tr>
</table>

---

## 致谢与开源协议

- Velo 基于优秀开源项目 [cardisoft/cardinal](https://github.com/cardisoft/cardinal)（MIT License）构建与深度演进，在此向原项目作者与全部贡献者致敬。
- 本项目遵循 [MIT License](LICENSE) 开源。
