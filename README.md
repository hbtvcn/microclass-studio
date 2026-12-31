# 微课工坊 · MicroClass Studio

> 老师录好课，上传即自动剪辑合成。**课件与老师头像同步、声音口型动作对齐、绿幕自动抠图、导出 MP4、投屏到大屏**。
> 免安装、免注册、本地优先处理，专为不会剪辑的老师设计。

当前稳定版：**v1.5.8**（2026-12-31） · 支持 **Android / Windows / Linux（x64 与 ARM64）**

---

## 一、它解决什么问题

老师通常已经自己录好了两段视频：一段课件录屏（或课件图片），一段绿幕前的出镜讲解。
传统做法要打开剪辑软件，手动对齐、抠图、去停顿、遮挡课件里自带的小窗，费时还容易不同步。

**微课工坊**把这套流程一次做完：

1. **以老师讲解视频为唯一时钟**：讲到哪一页，课件就翻到哪一页；画中画头像与声音、口型、手势严格同步，不会越到后面越飘。
2. **自动去停顿**：按录音音量自适应识别冗长静音，剪掉「嗯……」「卡壳」和空白等待，可保留/剪掉任意段，带 25% 安全阀防止误剪。
3. **绿幕自动抠图**：自动识别绿幕颜色（含浅青绿、褶皱绿幕），自适应抠图强度，去绿边（despill），只保留老师上半身。
4. **横竖屏自适应**：老师横屏、竖屏、人像偏左/偏右都能自动框住上半身，不变形、不切头；课件按原始比例铺满。
5. **去头顶壁画 / 遮挡课件自带小窗**：头顶是墙面壁画时可擦掉背景；课件录屏自带老师小窗时可自动检测并遮挡，或直接选用「课件自带老师」模式彻底去重影。
6. **画质与声音**：标准 / 高清 / 极致三档画质；EBU R128 响度归一化到 −16 LUFS，消除忽大忽小。
7. **自动字幕（可选）**：云端 Whisper 兼容语音识别，把老师讲解烧录成中文字幕；识别失败不阻断导出。
8. **投屏与在线升级**：同一 WiFi 下 DLNA/UPnP 投屏到电视；APP 内检查更新、不丢课程数据。

---

## 二、下载安装（选你对应的系统）

所有安装包统一放在 **[Releases 最新发布页](https://github.com/hbtvcn/microclass-studio/releases/latest)**，点对应文件下载即可。

| 系统 | 下载文件 | 安装方式 |
| --- | --- | --- |
| **安卓手机 / 平板** | `microclass-studio-android-1.5.8.apk` | 传到手机直接点击安装，允许「未知来源」即可；支持 Android 5.1+（建议 9+） |
| **Windows 10/11 (64位)** | `microclass-studio-windows-x64-1.5.8.exe` | 单文件便携版，双击打开，无需安装；若提示「Windows 已保护你的电脑」→「更多信息」→「仍要运行」 |
| **Linux x86_64** | `microclass-studio-linux-x64-1.5.8.deb`（Ubuntu/Debian/Deepin/UOS 双击安装）或 `microclass-studio-linux-x64-1.5.8.tar.gz`（通用解压即运行） | 见下方 Linux 说明 |
| **Linux ARM64** | `microclass-studio-linux-arm64-1.5.8.deb` 或 `microclass-studio-linux-arm64-1.5.8.tar.gz` | 适配 ARM64 设备（如国产 CPU / 开发板 / ARM 云主机） |

> 未购买代码签名证书，Windows / 安卓会提示「未验证的应用」，属正常现象，软件不含联网上传行为：素材与成片默认只在本机处理。

### Linux 详细说明

- **deb 安装（推荐 Ubuntu / Debian / Deepin / UOS / 统信）**
  ```bash
  sudo dpkg -i microclass-studio-linux-x64-1.5.8.deb
  # 若提示缺依赖：
  sudo apt --fix-broken install
  ```
  安装后在开始菜单搜「微课工坊」，或终端运行 `microclass-studio`。
- **tar.gz 便携版（任意 Linux 发行版）**
  ```bash
  tar -xzf microclass-studio-linux-x64-1.5.8.tar.gz
  cd 微课工坊-Linux-x64-1.5.8
  ./启动微课工坊.sh
  ```
- 若系统缺少运行库，安装：`libgtk-3-0 libnss3 libasound2 libgbm1 libxss1 libatk-bridge2.0-0 libx11-xcb1`。

---

## 三、3 步做出第一节微课

### 第 1 步：上传素材
打开「课件 + 头像同步」工作台：
- **选择课件**：课件录屏视频（MP4 等），或逐页的课件图片；
- **选择老师视频**：绿幕前录好的出镜讲解视频（横屏竖屏均可）。

两个都上传后，系统自动检测绿幕颜色、人像位置与课件翻页点，显示「已自动同步」。

### 第 2 步：预览与微调
- 拖动进度条核对讲解与翻页；头像可直接**拖动对齐课件**，右下角圆点**拖动缩放**；
- 如果课件录屏里自带一个小老师窗口，勾选「遮住课件自带小窗」并拖动虚线框盖住它；
- 如果课件本身就是合成好的（已有老师），可选「用课件自带老师」直接去重影；
- 头顶有壁画/白墙时勾选「去掉头顶上方的墙面 / 壁画」，用「清理高度」滑块擦到看不见为止；
- 需要更高画质或统一音量时，在合成选项里选「高清 / 极致」、保持「音频响度归一化」开启。

### 第 3 步：合成与导出
点「合成画中画微课」→ 完成后「下载合成视频」得到 H.264/AAC 的 MP4。
可继续「送去自动去停顿」→「投屏到大屏」在电视上播放。

**只剪辑单段视频**（不需要画中画）时，用顶栏「上传去停顿剪辑」：拖入视频 → 自动分析停顿 → 在时间轴上点选要保留/剪掉的段 → 导出。

---

## 四、效果校验

同一份课件分别使用**横屏老师（人像偏右）**与**竖屏老师（人像居中）**合成的四帧校验：

![横竖屏自适应四帧校验](docs/images/横屏自适应-四帧校验.png)

分开模式（课件无老师 + 绿幕老师独立合成）留档校验：

![分开模式四帧校验](docs/images/分开模式留档-四帧校验.png)

完整功能说明、常见问题与素材录制建议见 **[功能与使用说明](docs/功能与使用说明.md)**。

---

## 五、项目结构

```
app/                 前端 Web 应用（UI / 预览 / 本机导出 / 在线升级）
server/              可选云端服务：ffmpeg 合成 + ASR 字幕 + DLNA 投屏
desktop/             Electron 桌面端主进程（Windows / Linux 共用）
android/             Capacitor 安卓工程 + 原生 ffmpeg-kit 合成引擎
tools/               发版脚本 release.js、一键编译 build.sh、电脑测试台 desktop-lab/
docs/                功能与使用说明、常见问题、更新与发布指南、效果校验图
dist-ota/            在线升级静态包（version.json + 前端资源）
```

## 六、自己编译 / 参与改进

详见 [更新与发布指南](docs/更新与发布指南.md)。简要步骤：

```bash
npm install                    # 桌面端依赖（desktop/ 目录）
npm install                    # 安卓端依赖（android/ 目录）
node tools/release.js          # 同步各端资源副本并生成 OTA 升级包
bash tools/build.sh            # 一键编译 Windows EXE / Linux 目录 / Android APK
```

也可以在电脑上先跑「电脑测试台」验证参数，不必反复传手机：
```bash
bash tools/desktop-lab/启动电脑测试台.sh   # 打开 http://127.0.0.1:8792
```

## 七、版本与更新

完整更新记录见 [CHANGELOG.md](CHANGELOG.md)。版本真相源为 `app/version.json`，
发版用 `node tools/release.js <新版本> "<更新说明>"` 自动同步版本号、更新日志、各端副本与 OTA 升级包。

## 八、许可与第三方组件

本项目代码采用 MIT 许可（见 [LICENSE](LICENSE)）。运行时依赖以下第三方组件，各自遵循其许可：
- **Electron**（MIT）— Windows / Linux 桌面容器
- **Capacitor**（MIT）— 安卓 WebView 容器
- **ffmpeg-kit-min-gpl 6.0-2.LTS**（GPL/LGPL 及 FFmpeg 组件许可）— 安卓端原生合成引擎，源码与许可见 [ffmpeg-kit](https://github.com/arthenica/ffmpeg-kit)
- **FFmpeg**（LGPL/GPL，取决于编译选项）— 服务端合成与桌面端内置库

分发二进制包时请遵守对应第三方许可；如需商用闭源分发，请把 ffmpeg-kit 替换为 `ffmpeg-kit-min` 或 `ffmpeg-kit-min-lgpl` 构建。
