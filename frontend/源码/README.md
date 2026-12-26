# EESIX 车辆测试与工程分析（Vue 3 版）

用 Vue 3 + Vite 重写的 EESIX 桌面界面，视觉与布局对齐原 PySide6 版本（同一套设计 token、同一套导航与曲线工作区），并增加了**串口 + WiFi/TCP 双通道实时接入**。

- 界面：Vue 3 单文件组件 + 手写 Canvas 曲线（无图表库依赖）
- 串口：Web Serial API，浏览器与桌面版共用一套代码
- WiFi/TCP：Electron 主进程持有 TCP socket，经预加载桥把数据转给界面（桌面版专属）
- 桌面：Electron 壳，一套代码打包 Windows `.exe` 与 Ubuntu `AppImage / deb`

---

## 一、快速开始

```bash
npm install

# 浏览器里开发（推荐 Chrome / Edge，Web Serial 只在 Chromium 内核可用）
npm run dev            # http://127.0.0.1:5178

# 桌面窗口里开发（自动拉起 Vite 再开 Electron）
npm run desktop
```

打开后默认进入「曲线」页，已内置一份 30 秒演示会话。想看串口实时效果又暂时没有硬件，可以在「设备」页点 **演示数据流**，或直接访问 `?demo=1#devices`。

---

## 二、数据接入（串口 / WiFi·TCP）

「设备」页顶部可切换 **串口** 与 **WiFi / TCP** 两种接入方式。两者共用同一套解析管线，所以波形、姿态面板、报告等所有下游能力完全一致。

### 2.0 WiFi / TCP 接入

浏览器渲染进程开不了裸 TCP socket，所以真正的 socket 放在 Electron 主进程里，通过预加载脚本 `electron/preload.cjs` 暴露的 `window.tcpBridge` 与界面通信。此功能**仅在打包的桌面版可用**（浏览器里会提示不支持）。

两种模式：

| 模式 | 用法 | 适用场景 |
| --- | --- | --- |
| 客户端 | 填设备 IP + 端口，主动连过去 | 设备端监听 TCP 端口 |
| 服务端 | 本机监听一个端口，等设备连入 | 设备主动上报数据 |

**无硬件也能验证整条链路**：点「启动模拟设备」，本机会开启一个 TCP 服务端（默认 9100 端口）持续发送 IMU 数据；再把模式设为「客户端」、主机填 `127.0.0.1`、端口填 9100，点「建立 TCP 连接」，即可看到姿态面板和波形实时刷新。模拟设备会先发一行中文表头，通道会自动按 IMU 名称建轨。

报文的解析协议与串口完全相同（见 2.1），支持 CSV / 键值对 / JSON / 原始报文。

### 2.1 支持的解析协议

| 协议 | 示例报文 | 说明 |
| --- | --- | --- |
| CSV 数值行 | `12.34,56.78,90.12` | 按分隔符切分，全部转数值；首行若是文字表头会自动用作通道名 |
| 键值对 | `travel=12.3;pitch=4.7` | 支持 `=` 或 `:`，键名即通道名 |
| JSON 行 | `{"travel":12.3,"pitch":4.7}` | 只取数值字段，键名即通道名 |
| 原始报文 | 任意文本 | 只进报文监视区，不建通道 |

- 通道按出现顺序自动创建，颜色循环使用 4 色板，可在左侧点通道名重命名。
- 「首列为时间」勾选后，第一列当作秒数；否则用报文到达时间做时间轴。
- 缺测值（空字段 / 非数值）会被记成数据缺口，图上用棕色区块标出。

### 2.1.1 姿态传感器（IMU）

设备页顶部有实时姿态面板：人工地平仪 + 横滚 / 俯仰 / 偏航角度 + 三轴加速度 + 三轴角速度 + 板载温度。只要通道名匹配下列任一个（忽略大小写与空格），就会自动接入面板：

| 数据 | 中文通道名 | 英文别名 |
| --- | --- | --- |
| 横滚 | 横滚角 | roll / rollangle / phi |
| 俯仰 | 俯仰角 | pitch / theta |
| 偏航 | 偏航角 | yaw / heading / psi |
| 加速度 X/Y/Z | 加速度X / 加速度Y / 加速度Z | ax / ay / az、accelx…，accx… |
| 角速度 X/Y/Z | 角速度X / 角速度Y / 角速度Z | gx / gy / gz、gyrox…，gyx… |
| 温度 | IMU温度 / 温度 | temperature / temp |

例如发一行带表头的 CSV，随后每 20 ms 一帧：

```
roll,pitch,yaw,ax,ay,az,gx,gy,gz,temp
-11.4,9.5,218.5,0.179,0.116,1.031,-15.6,-14.2,2.5,36.8
```

或用键值对：`roll=-11.4;pitch=9.5;yaw=218.5;ax=0.179;...`。点「演示数据流」可直接看模拟 MPU6050 效果，无需硬件。

### 2.2 发送

- 支持 ASCII 与 HEX（如 `01 03 00 00 00 0A C5 CD`），可自动追加 `CRLF`。
- 「存为快捷」把当前内容存成快捷指令（最多 8 条，存在 localStorage）。

### 2.3 Linux 串口权限（重要）

Ubuntu 下普通用户默认没有串口读写权限，必须把自己加进 `dialout` 组：

```bash
sudo usermod -aG dialout $USER
# 之后注销并重新登录（或重启），组权限才生效
groups | grep dialout        # 确认已生效
```

否则会看到「串口打开失败，可能被其他程序占用」。

### 2.4 浏览器 / 桌面版的差别

| | 浏览器（Chrome / Edge） | 桌面版（Electron） |
| --- | --- | --- |
| 选端口 | 浏览器原生弹窗 | 系统对话框列出端口（只有一个时自动选中） |
| 前提 | 必须是 `localhost` 或 `https` | 无此限制 |
| 权限 | 首次授权后可复用 | 已授权设备自动放行 |

Firefox / Safari 没有 Web Serial，只能用桌面版。

---

## 三、功能页

| 页面 | 状态 | 说明 |
| --- | --- | --- |
| 工作台 | 可用 | 会话指标、快捷入口、当前会话与最近登记 |
| 设备 | 可用 | 串口连接、参数配置、姿态传感器实时面板、实时波形、报文监视、发送、CSV 导出 |
| 姿态三维 | 可用 | 姿态传感器三维模型（山野自行车 / IMU 模块）、实时姿态映射、拖拽视角、自由演示 |
| 曲线 | 可用 | 多轨工程曲线、通道开关、选区、游标、播放时间轴、布局保存 |
| 专项 | 可用 | FFT 幅值谱、Top5 频率成分、频段与点数切换、频谱导出 |
| 报告 | 可用 | 随实时数据自动重算的图文报告（数据结论 + 迷你波形 + 七节解读），可导出 HTML / Markdown、可打印 |
| 资产 | 可用 | 通道指标总表、会话登记、CSV / JSON 导出、存为对比快照 |
| 导入 | 可用 | 拖入 CSV / TXT / LOG，自动识别表头与时间列 |
| 项目 | 可用 | 项目档案增删改、设为当前项目，与会话上下文联动 |
| 车辆 | 可用 | 车辆档案增删改（类型、配置、传感器清单）、设为当前车辆 |
| 对比 | 可用 | 两条快照同名通道叠加曲线，均值/峰峰值/主频差异对比 |
| 视频 | 可用 | 导入本地视频、播放控制、时间标记、与曲线时长对齐 |
| 空间 | 可用 | GPS 三维轨迹绘制、按速度/时间着色、里程统计、轨迹导出 |
| 轨迹图 | 可用 | XY 相图 / 示功图：任选两通道互绘成回环，渐变着色 + 环填充 + 流动光标，单循环示功面积、相位滞后、相关系数、等效斜率、充盈度等工程指标，CSV 导出 |
| 内嵌数据库 | 可用 | 查看随 exe 分发的 SQLite 库（`database/eesix.db`）：表清单与行数、只读 SQL 查询、恢复内置副本 |

### 轨迹图（XY 相图）

「空间」页画的是 GPS 经纬度行驶轨迹；「轨迹图」页画的是**工程相图**——把任意两个通道分别作为横轴和纵轴，按时间顺序把采样点连成一条轨迹。常用来观察两路信号的耦合关系与迟滞回线（如「前悬挂行程 vs 俯仰角」形成的闭合环）。

- 顶部选 X / Y 通道，默认自动挑「行程类」和「俯仰/力类」通道。
- 轨迹按时间从青到橙渐变，环内半透明填充，配一个沿轨迹流动的游标；画布内嵌图注直接说明理由。可切换「填充 / 等比 / 网格 / 起终点」。
- 英雄指标：**单循环示功面积**（自相关估主周期后按一个循环用鞋带公式算，避免多圈累加虚高）；下方四张指标卡：相位滞后（互相关求位移，ms）、相关系数、等效斜率、充盈度（环面积占外接矩形比例）。
- 基础统计：轨迹点数、时长、主周期、循环数、轨迹长度、X/Y 范围。
- 可导出 `time, X, Y` 三列 CSV。

### 曲线页操作

- 滚轮缩放，双击复位，单击定位游标
- 「通道」按钮开合左侧通道树
- 「选区」在当前游标前后各 1 秒标出高亮区间
- 「保存布局 / 恢复默认」把通道可见性和缩放状态存到 localStorage
- 时间轴支持播放、拖动定位

### 内嵌数据库（SQLite）

桌面版把 `database/eesix.db`（12 张表：`sessions / channels / samples / blobs / uploads / reports …`）**打包进 `app.asar`**，随 exe 一起分发，不依赖任何外部数据库服务：

- 启动时主进程（`electron/embedded-db.cjs`）从 `app.asar/database/eesix.db` 读出内嵌库；
- 首次启动释放一份可写副本到用户目录（`%APPDATA%\eesix-vue\eesix.db`），之后一直用这份副本；
- 用 **sql.js**（WASM 版 SQLite，免原生编译、跨平台一致）打开副本，经 IPC 提供 `db:info / db:query / db:reset`；
- 渲染进程通过预加载桥 `window.eesixDb` 访问，界面内只读：仅放行 `SELECT / WITH / PRAGMA / EXPLAIN` 单条语句，最多返回 500 行；
- 「内嵌数据库」页可看库结构、点表名预览前 100 行、手写 SQL 查询，「恢复内置副本」会用 asar 内的原始库覆盖用户目录副本；
- 写入仍由 `scripts/*.py` 数据管线负责（`build_local_db.py` 重建库 → 重新打包即可更新内嵌内容）。浏览器开发模式下没有主进程，该页会提示仅在桌面版可用。

---

## 四、打包

### 4.1 Windows

```bash
npm run dist:win
```

默认产物在 `release/`。若该目录被残留进程锁住（报 `The process cannot access the file because it is being used by another process`），不必杀进程，换一个全新输出目录即可：

```bash
npx electron-builder --win -c.win.signAndEditExecutable=false -c.directories.output=release-final
```

本次最终产物在 `release-final/`：

- `EESIX Setup 0.1.0.exe` — NSIS 安装包，可选安装目录
- `EESIX-Portable-0.1.0.exe` — 免安装绿色版
- `win-unpacked/EESIX.exe` — 免安装目录版

> **打包报「Cannot create symbolic link」时**
> electron-builder 解压 `winCodeSign` 需要创建符号链接，普通 Windows 账户默认没有这个特权。三种解法，任选其一：
> 1. 设置 → 隐私和安全性 → 开发者选项 → 打开「开发人员模式」，再重新打包（推荐，能正常写入图标和版本信息）
> 2. 用管理员身份的终端执行 `npm run dist:win`
> 3. 直接跑 `npm run dist:win:nosign` —— 跳过签名与资源改写，能出包，但 exe 用 Electron 默认图标
>
> 国内网络建议先设置镜像：
> ```bash
> set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
> set ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
> ```

### 4.2 Ubuntu

把整个项目拷到 Ubuntu 上，一条命令：

```bash
bash build-linux.sh
```

脚本会检查 Node 版本、装依赖、生成图标、打包，并打印后续的串口权限设置。

也可以手动执行：

```bash
npm install
npm run dist:linux
```

产物：

- `EESIX-0.1.0.AppImage` — `chmod +x` 后直接运行
- `eesix_0.1.0_amd64.deb` — `sudo dpkg -i` 安装

如果 AppImage 报 sandbox 错误（部分发行版禁用了 unprivileged user namespaces）：

```bash
./EESIX-0.1.0.AppImage --no-sandbox
# 或
sudo sysctl -w kernel.unprivileged_userns_clone=1
```

> **为什么 Linux 包必须在 Linux 上打？**
> AppImage 打包要给图标创建符号链接、嵌入 Linux 版 Electron，Windows 上做不了。这和 PyInstaller 不能交叉编译是同一类限制。Windows 包同理，也建议在 Windows 上打。

### 4.3 只在浏览器里用

`npm run build` 产出的 `dist/` 是纯静态站点，用任意静态服务器托管即可，但**必须**是 `localhost` 或 `https`，否则 Web Serial 不可用。

---

## 五、目录结构

```
eesix-vue/
├── build/icon.png           应用图标（由 scripts/make-icon.cjs 生成）
├── database/
│   ├── eesix.db             内嵌 SQLite 库（打包进 app.asar，随 exe 分发）
│   └── schema.sql           库结构 DDL（由 scripts/build_local_db.py 生成）
├── electron/
│   ├── main.js              主进程：窗口、app:// 协议、串口权限、端口选择
│   ├── embedded-db.cjs      内嵌数据库：读取 asar 内的 eesix.db、sql.js 打开、db:* IPC
│   ├── preload.cjs          预加载桥：window.tcpBridge / window.eesixDb
│   └── package.json         声明该目录为 CommonJS
├── scripts/
│   ├── dev-electron.cjs     一条命令拉起 Vite + Electron
│   ├── make-icon.cjs        纯 Node 生成 PNG 图标，无第三方依赖
│   └── smoke-test.cjs       打包冒烟测试：启动 exe，用 CDP 检查渲染并截图
├── build-linux.sh           Ubuntu 一键打包
├── src/
│   ├── App.vue              外壳：顶栏 / 导航栏 / 会话上下文条 / 页脚
│   ├── main.js              入口，hash 路由
│   ├── store.js             数据层：响应式 meta + 非响应式采样缓冲
│   ├── serial.js            Web Serial 接入与四种协议解析
│   ├── chart.js             Canvas 曲线绘制核心（多轨、游标、缺口、选区）
│   ├── dsp.js               统计、FFT、缺口检测、二分查找
│   ├── csv.js               CSV 导入
│   ├── report.js            报告生成（HTML + Markdown，含迷你波形与数据解读）
│   ├── ai.js                本地数据解读引擎（纯统计，无网络）
│   ├── registry.js          会话登记表（localStorage）
│   ├── archive.js           项目/车辆档案与对比快照（localStorage）
│   ├── persistence.js       压缩存档与环形缓冲（IndexedDB）
│   ├── waveform.js          EVZ2 列式压缩编解码
│   ├── quality.js           数据质量评分
│   ├── imu.js / model3d.js  姿态数据读取与轻量 3D 渲染
│   ├── styles/app.css       设计 token 与全局控件样式
│   ├── components/          ChartCanvas / AttitudeGauge / ImuModel3D 等
│   └── views/               各页面
└── vite.config.js
```

### 打包后自检

```bash
npm run smoke
```

会启动 `release/win-unpacked/EESIX.exe`，通过调试协议检查导航项、Canvas 是否真的画出来、Web Serial 是否可用，并在 `release/smoke.png` 留一张截图。用来确认 `app://` 协议和 asar 路径没出问题。

### 单元测试

```bash
npm test
```

用 Vitest 测试 DSP（统计 / FFT / 缺口检测 / 插值）、串口协议解析（CSV / 键值对 / JSON / HEX）、数据质量评分、EVZ2 波形压缩往返、IndexedDB 存档与环形淘汰。当前 42 个用例。

### 会话自动保存与恢复

采集过程中每 30 秒自动存一份到 IndexedDB（抽稀副本，不影响内存采样）；断开串口时强制保存一次。下次打开应用会提示"发现存档"，可一键恢复。资产页可手动"存为对比快照"，并在快照表格中"回放"（载入曲线页重看）。

**本地存档采用 EVZ2 列式压缩**（思路同 Parquet）：固定采样率时不存时间列，只记起点和步长；采样值按列连续存放后用 gzip 压缩。实测比直接存 JS 数组小 3–4 倍，比 CSV 文本小 8–10 倍。元信息与压缩二进制分表存放，列表页只读轻量元信息，恢复时才解码。

**环形缓冲策略**：同一会话的自动保存互相覆盖（不会堆积重复副本）；自动存档最多 24 条；总占用超过 256 MB 时按时间从旧到新淘汰。资产页「本地存档」卡片实时显示占用、原始数据量和压缩比，也可点「立即存档」手动保存。旧版未压缩存档仍可读取恢复。

缓冲区满 12 万点时会裁剪最旧 20%，裁剪区间会被记录，避免静默丢数据。

也可以指定 exe 和截图路径：

```bash
node scripts/smoke-test.cjs "release-final/win-unpacked/EESIX.exe" "release-final/smoke.png"
```

### 数据流设计

高频串口数据不能进 Vue 的响应式系统，否则 100 Hz 的 push 会触发成百上千次组件更新。因此：

- `meta` 是 `reactive`，只放元信息和 250 ms 刷新的统计值
- `buffers` 是普通 `Map`，存真正的采样数组
- 图表用 `requestAnimationFrame` 主动读 `buffers`，靠版本号 `signal.version` 判断是否需要重绘

---

## 六、和原 PySide6 版本的关系

- 外壳布局对齐原版 `shell.py` / `analysis.py`，视觉已改为户外运动竞技风：深炭黑底 + 荧光黄绿 / 电光蓝 / 橙红，斜切面板、发光曲线、胶囊控件；保留「竞技 / 日间 / 跟随」主题切换，默认竞技
- 外壳布局对齐 `shell.py`：62 px 顶栏、5.25 rem 导航栏、会话上下文条、页脚
- 曲线工作区对齐 `analysis.py`：工具栏、通道面板、多轨 plot、质量徽章、时间轴
- 报告是随实时数据重算的图文排版：深色渐变横幅给出一句话数据结论，四个指标卡 + 迷你波形 + 七节解读，结论全部来自本地统计（不联网、不调用任何 AI）。导出 HTML / 打印与预览一致。

原版读 Parquet，本版读串口和 CSV；原版用 pyqtgraph，本版用手写 Canvas。
