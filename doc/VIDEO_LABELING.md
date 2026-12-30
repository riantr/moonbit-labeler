# 视频标注 Schema 与工作流

> 本文档描述 **Proton / CEF 版本**（`frontend/` + `extensions/labeler/`）的视频标注实现。
> `app_moui/` 是另一个原生实验分支，尚未进入生产路径。

## 1. 设计原则

- **一个视频一个 JSON**。标注不按帧拆成多个文件，全部落在
  `Label@<dataset>/<basename>.json` 里。
- **每帧一套标注**。这是核心：早期实现把"当前帧的标注"合并进一个扁平集合再写盘，
  结果第 5 帧画的框会悄悄出现在第 9 帧上，两帧永远无法不同。
- **归一化与投影在后端**。`extensions/labeler/video_label.mbt` 拥有磁盘 schema，
  前端只负责"哪一帧"和"画什么"。这样 schema 只有一个真相来源，也能被 CI 测到。

## 2. 文件约定

| 布局 | 视频 | 标注 |
|---|---|---|
| 数据集布局 | `Video@demo/clip_001.mp4` | `Label@demo/clip_001.json` |
| 扁平布局 | `D:/photos/clip_001.mp4` | `D:/photos/clip_001.json` |

判定规则与图像模式一致（见 `labeler.mbt` 的 `label_path_for`）：先看目录名前缀
`Video@`，再退化到扩展名嗅探（`.mp4/.mov/.mkv/.avi/.webm/.m4v`）。

## 3. JSON schema

### 3.1 图像模式（不变）

```json
{
  "img_name": "1800003_0.jpg",
  "infos": [
    { "id": "obj_abc12", "shape": "polygon", "type": "scissors",
      "points": [[120, 80], [180, 90], [200, 200], [110, 220]] }
  ],
  "bindings": []
}
```

### 3.2 视频模式（`frame_labels`）

```json
{
  "img_name": "clip_001.mp4",
  "infos": [],
  "bindings": [],
  "frame_labels": [
    { "frames": [12], "infos": [ ... ], "bindings": [ ... ] },
    { "frames": [24, 25], "infos": [ ... ], "bindings": [ ... ] }
  ]
}
```

### 3.3 字段语义

| 字段          | 类型     | 含义                                                        |
|---------------|----------|-------------------------------------------------------------|
| `img_name`    | string   | 原始视频文件名（保留扩展名）                                |
| `infos`       | object[] | **默认标注集**，见下方说明                                   |
| `bindings`    | object[] | 默认集里的关联                                              |
| `frames`      | number[] | 默认集适用于哪些帧（缺省 / 空 = 适用于所有帧）              |
| `frame_labels`| object[] | **按帧的标注集**，每项自带 `frames` / `infos` / `bindings`   |

### 3.4 默认集 vs 按帧集

- 顶层的 `infos` / `bindings` / `frames` 组成**默认集**，永远是第一个集合。
  默认集 `frames` 为空表示"适用于所有帧"；非空表示"只适用于这些帧"。
- `frame_labels` 里每一项是**按帧集**。投影时按帧集优先于默认集。
  应用自己写出的文档，一个帧只属于一个按帧集；但**读**的时候重叠的集合
  不会报错——**第一个命中的按帧集赢**（`project_frame_set` 从前往后扫）。
  手工编辑过的文件如果让两个集合都覆盖同一帧，靠前的那个说了算，
  靠后的那个对那一帧永远不会被看到。
- **向后兼容**：早期版本写出的"扁平单集合"文件，顶层就是默认集，
  `frames` 列了哪些帧就适用于哪些帧——读出来行为完全一致，不需要迁移。

> 将来若要支持"按帧区间"或"轨迹"，可以在 `frame_labels` 之上再加
> `tracks: [{ id, start, end, infos: [...] }]`，向后兼容。

> **批量导出不含视频**。`export_voc_folder` / `export_yolo_folder` /
> `export_coco_file` 走的是"标签文件的名与图片文件同名"这条规则
> （`find_image_filename` 找不到同名图片就跳过），所以一个视频的
> `frame_labels` **不会**被导出——VOC / YOLO / COCO 本身也没有"帧"这个概念。
> 视频的标注要自己从 `frame_labels` 里取。

## 4. 帧↔标注绑定策略

前端只持有**当前帧**的一套标注：

```
state.currentVideo       // 当前视频 { name, path, ext, sizeBytes }
state.currentFrame       // 当前帧号 (number)
state.label              // 当前帧的标注集（与图像模式同一个结构）
state.annotatedFrames    // 该视频已标注的帧号列表（时间轴打点用）
```

### 4.1 切帧流程

```
用户拖动 timeline / 上一帧 / 下一帧
  → selectFrame(idx)
    → 切帧前若有 dirty → flushCurrentFrame()（把当前帧写回）
    → loadLabelForFrame(video, idx)
      → 后端 read_video_label 按帧投影出该帧的标注集
      → setState({ label, annotatedFrames })
    → loadAndShowFrame(video, idx)
      → 后端 read_video_frame 抽帧 → data: URL → <img>
```

### 4.2 标注完成 / autosave 流程

```
用户标完一个对象
  → markDirty() → autosave 定时器
    → flushCurrentFrame()
      → serializeLabel(当前帧的 infos / bindings)   // 前端
      → write_video_label { path, frame, content }    // 后端
        → 后端把这一帧的集合替换进整个文档，其余帧原样保留
```

关键点在后端：合并逻辑在 `merge_video_frame_label`，前端不碰文档结构。

**写一帧会动到哪些帧？** 取决于该帧属于哪个集合：

| 该帧的标注来自 | 写一帧的后果 |
|---|---|
| 一个只含它自己的按帧集 | 只改这一帧 |
| 一个**共享**集合（`frames: [12, 24]`） | 整个集合一起改——共享集合是**按整体**编辑的 |
| 默认集，且它**列出了**这个帧（`frames: [12]`） | 同上，整个默认集一起改 |
| 默认集，且它 `frames` 为空（"适用于所有帧"） | **只有这一帧改**：默认集原样保留，被编辑的帧拿到自己的集合 |

最后一行是刻意的。早先的实现在这里**就地改写默认集**，于是：

> 在一个旧版扁平文档（顶层 `infos`、没有 `frames`）上，给第 12 帧画一个框，
> 这个框会**悄悄出现在第 20 帧上**——而这正是按帧 schema 存在的理由：
> 两帧永远无法不同。

所以现在默认集不再被就地改写：被编辑的帧得到自己的 `frame_labels` 条目，
其它帧继续投影默认集原来的内容。读旧文档的行为不变（§3.4 的向后兼容承诺
仍然成立），改的是**写**。

> 被编辑的帧因此出现在 `annotated_frames` 里；没被编辑的帧不算——
> 默认集代表的帧数无法枚举。

### 4.3 "复制到下一帧"

```
click 工具栏"复制到下一帧"
  → 把当前帧的 infos / bindings 浅拷贝
  → write_video_label { path, frame: next, content }   // 写到下一帧
  → selectFrame(next)
```

> 浅拷贝而不是新生成 id——这样下游消费方仍能按 id 跟踪同一物体跨帧的轨迹。
> 但两帧的坐标互相独立：在第 5 帧拖动一个点，不会移动第 9 帧的同一个点。

### 4.4 类别修订（重命名）作用于所有帧

工具菜单的「重命名类别」走后端 `rename_class` op。重写跑在**归一化后的文档**上，
因此顶层默认集和 `frame_labels[*].infos` 都会被改到——视频的每一帧都会跟着改名，
不会出现"默认集改了、某一帧还是旧名字"的分裂。详见 README 的 Features 一节。

后端改的是磁盘上的整份文档，而前端内存里只留着**当前帧**的那一份，所以改名之后
必须把当前帧重新读回来（`reloadCurrentFrame`）。这次重读**不是一次导航**，
因此它不参与帧切换的那套 token 排序：只有当应用已经切到别的帧时才放弃这次重读。
早先它和帧加载共用同一个 token，于是任何一次还在飞行中的帧加载都能把改名
悄悄吞掉，屏幕上的帧就留着旧类别名——下一次 autosave 会把它写回磁盘，把改名盖掉。

## 5. 后端 IPC 契约

| Op                 | Request                                     | Reply                                                        |
|--------------------|---------------------------------------------|--------------------------------------------------------------|
| `list_videos`      | `{ path, extensions? }`                     | `{ folder, videos: VideoEntry[] }`                           |
| `read_video_info`  | `{ path }`                                  | `{ path, duration_ms, fps, width, height, frame_count, codec, ok, error, message }` |
| `read_video_frame` | `{ path, frame, quality? }`                 | `{ path, frame, base64, mime, width, height, ok, error, message }` |
| `read_video_label` | `{ path, frame }`                           | `{ path, label_path, found, content, annotated_frames, set_count }` |
| `write_video_label`| `{ path, frame, content }`                  | `{ path, label_path, bytes, set_count }`                     |

> 字段名是 **snake_case**（`ToJson` 直接序列化结构体字段名），前端读的就是
> `label_path` / `annotated_frames` / `set_count`。

`VideoEntry` 字段：

```jsonc
{
  "name": "clip_001.mp4",   // 文件名
  "path": "D:/.../clip_001.mp4",
  "ext": ".mp4",
  "size_bytes": 12345678    // 用于排序/筛选
}
```

`read_video_label` 的 `content` 是**该帧的投影结果**（一个普通标注文档，
`frames` 固定为 `[frame]`），不是整个视频文档；`annotated_frames` 是该视频
所有已标注帧号的升序数组；`set_count` 是集合总数（默认集 + 按帧集），仅供诊断。

> **`annotated_frames` 统计所有集合里被列出的帧号**（默认集和按帧集都算）。
> 默认集若 `frames` 为空（"适用于所有帧"），它代表的帧数无法枚举，所以一个
> 都不计入——这样的文档一开始会报告 0 个已标注帧，时间轴也就没有打点。

> 注：本实现 **不缓存**抽帧结果。每次切帧都过 ffmpeg 抽一张 JPG。
> 后续要快可以加 `frame_cache` op + 本地 JPEG 目录缓存。

## 6. ffmpeg / ffprobe 依赖

视频解码走外部工具，**不内置、不自动下载**。缺失时 op 不会抛异常，而是返回
结构化错误，前端据此提示用户：

| `error`       | 含义                                       |
|---------------|--------------------------------------------|
| `tool_not_found` | 找不到 ffmpeg / ffprobe                 |
| `tool_failed`   | 工具跑起来了但失败（退出码非 0 等）     |
| `bad_request`   | 请求本身不合法（例如负帧号）           |

查找顺序（`extensions/labeler/media_tool.mbt`）：

1. 环境变量 `MOONBIT_LABELER_FFMPEG` / `MOONBIT_LABELER_FFPROBE`（指定可执行文件）
2. 环境变量 `MOONBIT_LABELER_FFMPEG_DIR`（指定目录）
3. 常见安装目录（Windows 与 POSIX 各一组）
4. 裸名交给系统 loader 在 `PATH` 上解析

结果缓存在 `Ref[Map[String, String]]` 里，所以一次进程内只探测一次。

## 7. 抽帧命令

```bash
ffmpeg -loglevel error -ss <seconds> -i <video> -frames:v 1 -q:v <q> -y <out.jpg>
```

- `-ss <seconds>`：把帧号换算成秒，`t = frame / fps`；`fps` 来自 ffprobe，探测失败时按 25 处理。
- `-q:v`：JPEG 质量（默认 3，调用方可在 1..31 之间指定）。返回的 base64 mime 固定 `image/jpeg`。
- 临时文件写在系统临时目录（`@fs.tmpdir`），读完立刻删除。

## 8. UI 增量（视频模式）

底部增加 `Timeline 组件`（不替换 statusbar）：

```
[ ◀上一帧 ] [ ▶下一帧 ] [ 00:01.234 / 00:30.000 ] [●━━━○━━━━━━━]
                                                      帧 37/900
[ ⎘ 复制此帧到下一帧 ]   [ ✓ 已标注 8 帧 / 总 900 帧 ]
```

`Timeline` 用 `<input type="range">` 实现就够。文件列表中视频条目带一个
▶ 角标，区分 JPG / PNG / MP4。

### 8.1 画布与视图（视频模式）

- **帧尺寸即画布尺寸**。抽到一帧后，画布按该帧的自然尺寸重新布局；
  覆盖层 `canvas.annotation-overlay` 与 `<img>` 共用同一个屏幕矩形，
  鼠标坐标才能直接换算成帧内像素。读数里的分母是**总帧数**
  （30 帧的片子读作 `0 / 30`），滑块的 max 是最后一个下标（0 基，`total - 1`）。
- **视图属于视频，不属于帧**。切到下一帧时画布会按新帧重新定尺，但
  **不重置缩放与平移**——逐帧标注的意义就在于把同一个物体画在多帧上，
  每次切帧都把用户刚调好的缩放冲掉是没法用的。换一个视频时才重新适配
  （`fitView`）。
- **切帧与选视频的竞态**。帧号在请求发出之前就记下来，视频选择与每次切帧
  各有一个令牌，于是：
  - 连点两次"下一帧"不会吞掉其中一次（目标帧与已显示帧分开记）；
  - 选视频的过程中用户已经切到别的帧，迟到的 `selectFrame(0)` 不会把
    用户拽回第 0 帧；
  - 拖动滑块会同时发出好几个 `selectFrame`（每个像素一个），被后一个
    超过的那次不会把 `currentFrame` 写回去——否则状态和画面会对不上，
    下一次 autosave 就会把标注写到错误的帧上；
  - 同一帧的 data URL 不变时浏览器不会再次触发 `load`，此时布局钩子
    由前端直接调用，不会漏掉重新布局。

### 8.2 未完成的手势属于它开始的那一帧

多边形的顶点、绑定的第一个端点都存在宿主 state 里，只有"切模式 / Esc /
把手势做完"才会清掉它们。切帧因此必须把它们一起清掉，否则：

- 半画的多边形会跟着切帧跑到新画面上，下一次点击就会**在新帧上**把它闭合；
- 挂起的 binding 指向的 id 在新帧上根本不存在，后端会把这种悬空 binding
  丢掉，于是这次绑定**无声消失**。

所以 `loadLabelForFrame` 在**导航**读帧时清掉 `draftPoints` 与
`bindingFromId`。但**重读**（改名之后的 `reloadCurrentFrame`）不是导航——
它读的就是屏幕上那一帧——所以不能清，否则会把用户正在画的东西扔掉。

同一个道理，选中项（`selectedId`）也属于它被选中的那一帧：**复制到下一帧**
会保留 id，所以不重置的话选中项会跟着复制走，"删除"删掉的是复制品而不是
用户选中的那一帧。导航时一起清掉。

切帧本身在离开当前帧之前会先 flush（`selectFrame` 里的
`await flushCurrentFrame()`），所以刚画完就切帧不会丢标注：那一帧先落盘，
再切。

### 8.3 撤销栈属于帧

撤销栈里存的是**当时屏幕上的那份 label 的快照**。图像模式在换图时
（`loadLabelFor`）会清空它，视频模式也必须一样：换帧时那份快照属于别的帧，
撤销会把它**盖回当前帧**，下一次 autosave 再把它写进磁盘——当前帧的标注
就这么没了，正是按帧 schema 要防的那种串帧。

所以 `loadLabelForFrame` 在读帧时（导航与重读都是）让宿主清空撤销栈：
- **导航**：当前帧换成了别的帧的 label，旧快照全都不属于它了；
- **重读**（改名之后）：label 被后端改写后的版本换掉了，旧快照里还是**改名前
  的类别名**，撤销等于把改名局部撤销。

改名本身不进撤销栈（`runRenameClass` 不调 `pushHistory`），所以清掉撤销栈
不会让改名变得不可撤销——它本来就不可撤销。

### 8.4 绑定的命中优先级

命中测试先扫 `bindings`，再扫 `infos`（`hitTestAnnotation`）——所以**一条
绑定线总是赢过它的两个端点**。这带来一个约束：

- 已经是一条绑定的端点的标注，**不能再被点中用来发起新的绑定**；
  点它命中的是那条绑定线，不是标注本身。
- 想给一个已经绑过的标注再加一条绑定，得从**另一个**没有绑定的标注发起。

这是刻意的取舍：否则就点不中绑定线、无法选中/删除已有的绑定了。

### 8.5 类别列表来自标签目录

侧边栏的类别列表是 `scan_classes` 扫出来的：它读**标签目录**里的 `.json`，
数出每个 `"type"` 出现的次数。视频数据集的标签在 `Label@<name>/`
（`video_path_to_label_path` 写在那里），所以扫描必须认得 `Video@` 这个前缀：

| 媒体目录 | 扫描的目录 |
|---|---|
| `Image@X/`   | `Label@X/` |
| `Video@X/`   | `Label@X/` |
| 其它（扁平布局） | 它自己 |

早先只有 `Image@` 被认得，于是视频数据集解析成了**视频目录本身**——那里面
一个标签文档都没有。结果是：类别列表退回内置的种子列表，视频自己的类别
一个都不出现，每个计数都是 0。用户只能靠手打类别名来标注。

同一个目录推导也被 `load_classes`（载入类别列表）和两个批量导出用。
导出的行为不变：视频文档仍然被跳过，因为 `find_image_filename` 只认图片
扩展名，`clip_001.mp4` 永远配不上图片——`exported_count` 依然是 0。

## 9. 测试

- `extensions/labeler/video_label_test.mbt` —— 帧隔离、合并语义、旧扁平格式兼容、
  `frame_labels` 在归一化后存活、悬空 binding 被丢弃（17 个）。其中两个用例盯着
  §4.2 那张表的最后一行：**旧版扁平文档（顶层 `infos`、没有 `frames`）上写一帧，
  那次编辑必须留在那一帧**——默认集原样保留，被编辑的帧拿到自己的集合。
- `extensions/labeler/video_op_test.mbt` —— dispatcher 公布了这些 op。
- `component_blackbox_test.mbt` —— 标签目录的推导（`derive_label_dir_from_media_dir`）：
  `Image@X` 与 `Video@X` 都映射到 `Label@X`，扁平布局保持原样；还有一个
  真正落盘的用例，跑 `scan_classes` 扫一个 `Video@demo` / `Label@demo`
  目录树，断言它把视频自己用的类别数出来、并且报的是标签目录。
- `tests/stdio/video_stdio_blackbox.test.mjs` —— 通过真实 `--stdio` 桥跑完整链路：
  逐帧隔离、`annotated_frames`、磁盘上的 `frame_labels` 形状，**视频数据集的
  类别扫描**（`scan_classes` / `load_classes` 必须读到 `Label@<name>`，并把视频
  自己的类别数出来；批量导出仍然跳过视频文档），以及**旧版扁平文档不串帧**
  （顶层 `infos`、没有 `frames`：写第 12 帧之后，第 20 帧必须还是原来的内容）。
  CI 装了 ffmpeg，
  因此带 `--expect-ffmpeg` 参数运行，会额外断言抽帧成功。
- `frontend/qa/video_controller_blackbox.test.mjs` —— 前端那一半：帧隔离、
  "复制到下一帧"保留 id 但不共享坐标、已标注帧列表与覆盖率读数、
  切帧保留缩放而换视频重新适配、选视频与切帧的竞态、重命名后当前帧要重新
  读回、并发只跑一次 ffprobe、ffmpeg 缺失时的提示、**切帧要清掉未完成的手势
  （多边形草稿 / 挂起的 binding），而重读当前帧不能清**。
  IPC 边界是假的（用的就是后端注册的 `ext:labeler/*` op 名），
  所以不需要 ffmpeg、不碰文件系统。
- `frontend/qa/layout_canvas_blackbox.test.mjs` —— 画布布局契约：没有尺寸的帧
  不布局；新图重置视图并适配；`preserveView` 只重新定尺、不动缩放。
- `tests/e2e/video_e2e.mjs` —— **打包后的应用**上的端到端检查：真视频 + 真 ffmpeg，
  通过 CDP 驱动界面：抽帧 → 画布按帧定尺 → 第 5 帧画框 → 第 9 帧必须为空
  （帧隔离）→ 缩放在切帧后必须保留 → 复制到下一帧 → Ctrl+S → 校验磁盘上的
  `frame_labels` → **第 12 帧上画多边形、关键点和绑定（另外三种图元，
  视频帧就是一份标注文档，不能只有矩形能用）** → **未完成的手势不能跟着切帧
  跑过去** → 重命名类别必须改到**每一帧**，且当前帧要重新读回（否则下一次
  autosave 会把旧类别名写回去）→ **类别列表必须显示视频自己的类别**
  （它扫的是标签目录，视频数据集的标签目录是 `Label@<name>`）。
  它需要打包好的应用与 ffmpeg，因此**不进 CI**，
  按文件头的说明在本地跑。
  脚本会**自己等应用起来**：先轮询 DevTools 端点、再挑中真正的应用页面
  （`https://proton.localhost/index.html`，而不是临时的 `about:blank`），
  所以调用方不必再睡固定的时间；在机器负载高时这两步以前会挂死
  （`Target.getTargets` 一直不回，最后变成 node 的 "unsettled top-level await"）。

> 前端 QA 套件（`frontend/qa/*.test.mjs`）现在由 CI 的 `frontend-qa` job 执行
> （Node 22 + `npm ci` + `node --test qa/*.test.mjs`）。
> 在此之前这套测试**没有任何 workflow 会跑**。

