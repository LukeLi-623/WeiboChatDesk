# 微博 WebIM 发送协议（公开黑盒观测整理）

> 依据网页版聊天（`https://api.weibo.com/chat`）可观察到的公开行为整理。
> 实现代码：`backend/send.py`；界面：`frontend/` 底部发送栏。
>
> 下文 gid / uid / fid / fileToken / 文件名均为**虚构占位**，只说明字段结构，
> 与任何真实账号、群或消息无关。`source=209678993` 是网页版公开的 appkey 常量。

## 概览

| 内容 | 接口 | 关键字段 |
|---|---|---|
| 群文字 / 表情 | `POST /webim/groupchat/send_message.json` | `content`、`id`(gid)、`media_type=0` |
| 群图片 | `fileplatform/init.json` → `uploadx.json` → `send_message.json` | `media_type=1`、`fids`、`content=分享图片` |
| 群文件 | 同上，`type=dm_attachment_default` | `media_type=5`、`content=文件名` |
| 群视频 | `/webim/2/multimedia/init.json` → `up.video.weibocdn.com/2/multimedia/upload.json` → `send_message.json` | `media_type=10`、`annotations.video_pic_fid` |
| 私信 | `POST /webim/2/direct_messages/new.json` | `text`、`uid` |

公共约定：

- 全部是 `application/x-www-form-urlencoded`（POST body）或 GET query；`source=209678993`
  是网页版自己的 appkey，必须带。
- 认证就是浏览器 Cookie（`SUB` / `SUBP` / `ALF` 等），没有独立 token。
- **HTTP 200 也可能是失败**：`{"error":"auth by Null spi!","error_code":21301}` 表示 cookie
  失效。任何实现都必须先看响应体里的 `error_code`，不能只看 HTTP 状态码。
- **最终发送响应要验收**：`send_message.json` 成功时必须带有效 `id` 或 `mid`，且
  `result` 不为 `false`、`error_code` 为 0/缺省。`result=false` / 非 0 `error_code`
  是明确拒绝；HTTP 200 但没有消息 ID 属于「结果未知」——可能已发出，必须提示用户去
  群里核对，不能当作成功清草稿，也不要自动重发。上传初始化/分片响应本来就没有消息
  ID，不适用这条（它们只要求各自的 `fileToken` / `fid`）。
- `t`（毫秒时间戳）不是必需的，但网页版每次都带；跟网页版一致最省事。

## 一、文字与表情

```
POST /webim/groupchat/send_message.json

content=你好&id=9000000000000001&media_type=0&is_encoded=0&setTimeout=50&source=209678993
```

成功的响应**就是一条完整消息**（可直接喂给解析器落库）：

```json
{"from_uid":900000001,
 "from_user":{"id":900000001,"screen_name":"示例用户","avatar_large":"https://…"},
 "time":1700000000,"id":9000000000000002,"gid":9000000000000001,
 "type":321,"sub_type":0,"content":"你好","media_type":0,"result":true,"mid":9000000000000002}
```

表情不是独立消息类型：网页版点表情只是往输入框插入 `[流泪]` / `[哈哈]` 这样的**文本短语**，
发送时 `media_type=0`，客户端渲染时按 `/webim/emotions.json` 的 `phrase → url` 映射换成图片。
本工具的表情面板复用同一份映射（`S.emoji`），因此不需要额外接口。

`annotations` 是可选字段（网页版会带 `{"webchat":1,"clientid":"…"}`），省略也能发送。

## 二、图片 / 文件

分两步：**上传拿 fid** → **发送引用 fid**。

### 1. 初始化

```
POST /webim/fileplatform/init.json

extprops={"uploadType":3,"recipientId":9000000000000001}
length=4742
name=photo.png
type=dm_attachment_pic          # 图片；文件用 dm_attachment_default
md5=<文件 md5>
check=<文件 md5>
source=209678993
```

`uploadType`：群聊 = 3，私信 = 1；`recipientId` = gid 或 uid。

响应：

```json
{"fileToken":"token-example-0001","length":1024,"urlTag":1}
```

`length` 是**分片大小（KB）**，不是文件大小——网页版（plupload）把它当作下一阶段每片的大小。

### 2. 分片上传

```
POST /webim/uploadx.json?source=209678993&is_chunk=1
Content-Type: multipart/form-data

source=209678993&filelength=4742&filecheck=&filetoken=token-example-0001
&startloc=0&selectId=9000000000000001&percent=100
&file=@photo.png
```

- 每片按 `startloc` 偏移顺序上传；中间片返回 `{"succ":true}`，**最后一片返回 `{"fid":"fid-example-0001"}`**。
- 分片大小取初始化响应里的 `length`（KB），示例文件会被拆成多片。
- `filecheck` 留空即可（网页版也是空字符串）。

### 3. 发送

```
POST /webim/groupchat/send_message.json

content=分享图片&fids=fid-example-0002&id=9000000000000001&return_detail=1&media_type=1&source=209678993
```

文件的差异只有两处：`type=dm_attachment_default`、`media_type=5`、`content=原始文件名`
（微博按 content 展示文件卡片，所以**不能用临时文件名**）。

## 三、视频

视频走独立的媒体服务，且**必须单独上传封面**，否则网页版卡片一直转圈。

### 1. 初始化

```
POST /webim/2/multimedia/init.json

extprops={"uploadType":3,"recipientId":9000000000000001}
length=22750
name=clip.mp4
type=dm_attachment_video
md5=<md5>&check=<md5>
mediaprops={"raw_md5":"<md5>","video_type":"dm_video","screenshot":0,
            "width":640,"height":360,"duration":3,
            "dm_video_props":{"togid":9000000000000001,"touid":0,"gid":0}}
source=209678993
```

响应带 `auth`（签名串）、`fileToken`（= upload_id）、`length`（分片 KB）等。

### 2. 分片上传（裸 body，不是 multipart）

```
POST https://up.video.weibocdn.com/2/multimedia/upload.json?source=…&filelength=22750
     &filecheck=<md5>&filetoken=<fileToken>&startloc=0&selectId=<gid>&percent=100
     &check=<md5>&sectioncheck=<该片内容的 md5>

X-Up-Auth: <init 返回的 auth>
Content-Type: application/octet-stream

<该片的原始字节>
```

- **`sectioncheck` 必须是这一片内容的 md5**（缺了报
  `Required String parameter 'sectioncheck' is not present`）。
- 最后一片返回 `{"fid":"fid-example-0003","result":"true","media_id":"…"}`。

### 3. 封面（可选但强烈建议）

网页版把视频首帧截成图，走**图片上传**（`fileplatform/init.json`，`dm_attachment_pic`）
拿到一个图片 fid，然后放进发送参数；没有封面时网页版卡片会一直显示加载态。

本工具用 ffmpeg 抽第 1 秒一帧 → JPEG → 按图片上传 → 作为 `video_pic_fid`。

### 4. 发送

```
content=分享视频&fids=<视频 fid>&id=<gid>&return_detail=1&media_type=10
&annotations={"video_pic_fid":"<封面 fid>","webchat":1}
&source=209678993
```

## 四、私信

```
POST /webim/2/direct_messages/new.json

text=你好&uid=900000001&is_encoded=0&decodetime=1&extensions={"clientid":"…"}&source=209678993
```

媒体：`fids` + `text=分享图片|文件名|分享视频` + `media_type=1|5|10`，封面放
`extensions={"video_pic_fid":"…"}`（注意群聊叫 `annotations`、私信叫 `extensions`）。

也可以发给自己（`uid` = 自己的 uid），用于回归验证。

**限流**：对方没关注你时，每天只能发 1 条留言消息，超了返回
`{"error":"在对方关注或回复你之前，你每天只能发送一条留言消息"}`。

## 五、常见问题

1. **发送响应不带 `fids` / `annotations`**：网页版是拿本地状态回填的。如果不补，
   落库后图片没有地址、视频没有封面。实现里用 `_enrich_resp()` 把已知 fid 补进去。
2. **文件卡片用 `content` 当文件名**：上传时用了临时目录里的 `pid-时间戳-name`，
   群友看到的就是这个名字。必须让 `name` / `content` 都是原始文件名。
3. **图片只认 jpg/gif/png/bmp/jpeg/tiff**：HEIC（iPhone 照片）要先转 JPEG。
4. **视频只能是 mp4**：mov/m4v 需要 ffmpeg 转码；时长上限 5 分钟、大小 100MB。
5. **`media_type` 是字符串**：表单里 `media_type=0` / `1` / `5` / `10`，发成整数不影响，
   但保持和网页版一致更好排查。
6. **不要用 multipart 上传整份大文件**：本工具的后端接收用裸 body（`POST /api/send/upload`），
   避免 Web 框架对单个 part 的大小上限，也方便前端用 XHR 显示进度。

## 六、本工具的实现映射

| 协议步骤 | 代码 |
|---|---|
| 会话 / cookie | `backend/send.py::_session`（`settings.read_cookie`，优先 `.env`） |
| 错误语义 | `_json_or_error`（21301 → `CookieExpiredError`） |
| 图片/文件上传 | `_upload_attachment` + `_upload_chunk` |
| 视频上传 + 封面 | `_upload_video` + `_extract_frame` |
| 群聊发送 | `send_group_text` / `send_group_media` |
| 发送后本地归档 | `Pipeline.archive_sent`（解析/入库/媒体/版本失效/失败边界；重复回推 `INSERT OR IGNORE`） |
| 私信 | `send_dm_text` / `send_dm_media` |
| HTTP 入口 | `POST /api/send`、`POST /api/send/upload`、`GET /api/send/info` |
| 界面 | `frontend/index.html#composer` + `app.js` 的「发送消息」段 |

发送成功后本地归档失败（写库/解析异常）时，接口仍返回 `ok:true`（上游确实收下了），
同时带 `archived:false` / `archive_pending:true`；Pipeline 会用这条消息的有效 `mid`
留下补抓边界，下一次同步或重启即可补回。界面显示「已发送（本地归档待补）」，不能
把它当成可重发的发送失败。实时通道与发送归档对同一条消息走 `INSERT OR IGNORE`，
只会广播一次。
