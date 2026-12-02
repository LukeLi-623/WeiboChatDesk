# 微博 WebIM 实时推送协议（公开黑盒观测整理）

> 依据网页版可观察到的公开行为整理，用于互操作性研究与个人备份。
> 实现代码见 `backend/live.py`。
>
> 下文所有 gid / uid / mid / 昵称 / 时间戳均为**虚构占位**，仅说明字段结构，
> 与任何真实账号、群或消息无关。

## 概览

微博网页版聊天（`api.weibo.com/chat`）的实时消息使用 **CometD 3.6.2**
（Bayeux 协议，Java 服务器）实现，传输层优先 **WebSocket**，降级为长轮询。

- **端点**：`wss://web.im.weibo.com/im`（WebSocket 直连，握手也走它）
- **认证**：浏览器 Cookie（`SUB` 等） + 一次 `report.json` 绑定调用
- **频道**：订阅自己的 uid 频道 `/im/<自己的uid>` 即可收到**全部**群聊 + 私信推送
  - 订阅 `/im/<群gid>` 会被服务器以 `403:can not subscribe ...:create_denied` 拒绝
    （权限策略不允许；不需要，也不要试图订阅）

## 完整流程

### 1. WebSocket 握手

```
CONNECT wss://web.im.weibo.com/im
Headers:  Cookie: <完整cookie>
          Origin: https://api.weibo.com
          User-Agent: <Chrome UA>

SEND: [{"id":"1","version":"1.0","minimumVersion":"1.0",
        "channel":"/meta/handshake",
        "supportedConnectionTypes":["websocket","long-polling","callback-polling"],
        "advice":{"timeout":60000,"interval":0}}]

RECV: [{"ext":{"ack":true},"minimumVersion":"1.0",
        "clientId":"bo...","supportedConnectionTypes":["websocket","long-polling","callback-polling"],
        "channel":"/meta/handshake","id":"1","version":"1.0","successful":true}]
```

要点：
- Content-Type 对 HTTP 形态必须是 `application/json`（`text/json` 会 500）
- 服务器明确支持 `websocket`，页面同款流程如此

### 2. 绑定 clientId（关键步骤，缺了就订阅不了）

```
POST https://api.weibo.com/webim/report.json
Body (form): data={"sid":"<随机15位>","type":1,"browser":"chrome","browser_ver":"...",
                   "screen":"1920x1080","os":"Win10","source_from":""}&source=209678993
Body (form): data={"sid":"<同一个>","type":3,"client_id":"<上一步 clientId>",
                   "client_id_old":""}&source=209678993
```

`type:1` 是会话初始化，`type:3` 把 cometd clientId 绑定到当前 cookie 账号。
**必须先绑定再订阅，否则 403 `create_denied`。**

### 3. 订阅

```
SEND: [{"id":"2","channel":"/meta/subscribe",
        "clientId":"<clientId>","subscription":"/im/<自己的uid>"}]
RECV: [{"channel":"/meta/subscribe","id":"2",
        "subscription":"/im/900000001","successful":true}]
```

自己的 uid 通过 `GET https://api.weibo.com/webim/query_primary_info.json?source=209678993`
的 `profile.id` 获得。

### 4. 长连接

```
SEND: [{"id":"3","channel":"/meta/connect","connectionType":"websocket",
        "advice":{"timeout":0},"clientId":"<clientId>"}]
RECV: [{"advice":{"interval":0,"timeout":170000,"reconnect":"retry"},
        "channel":"/meta/connect","id":"3","successful":true}]
```

- 服务器 connect 超时 **170s**：收到 connect 响应后应**立刻续发**下一条 connect
- `advice.reconnect:"retry"`：连接失败时重试；`"handshake"` 表示需要重新握手
- 无任何帧超过 ~5 分钟视为死连接，主动重连（指数退避 5s → 120s）

### 5. 消息推送

所有群消息（及各类型事件）以 publication 形式推送到 `/im/<uid>` 频道：

```json
[{"data": {
    "sub_type": 321,                    // 消息类型（见下表）
    "push_did": "1700000000000",
    "type": "groupchat",
    "info": {
      "gid": 9000000000000001,          // 群 id
      "group_name": "示例群聊",
      "id": 9000000000000002,           // 消息 mid
      "time": 1700000000,               // 秒级时间戳
      "content": "消息正文……",
      "from_uid": 900000002,
      "from_user": {"screen_name": "示例用户", "profile_image_url": "..."},
      "media_type": 0,                  // 0文本 1图片 5文件 14链接 …
      "fids": [9000000000000003],       // 图片/文件消息才有（可直接用 msget 下载）
      "current_version": 9000000000000004,
      "annotations": { ... }
    }},
  "channel": "/im/900000001"}]
```

**观测摘要**（不含任何真实账号信息）：
- 推送可同时覆盖多个群；图片消息带 `fids`
- `parser.py` 的 `parse_messages` 直接支持该格式（`sub_type` + `info` 包装）
- 推送内容直接 `save_message` 入库，与 REST 抓取结果同构

## sub_type 对照表（实测 + 归纳）

| sub_type | 含义 | 是否入库 |
|---|---|---|
| 321 | 普通消息（文本/图片/文件/卡片） | ✅ 入库 |
| 322/323/324 | 入群/退群/移除 | ✅ 系统消息 |
| 331 | 消息撤回 | ✅ |
| 332 | 协议同步（无内容、高频） | ❌ 跳过 |
| 333/335/337 | 免打扰/群信息/管理员变更 | ✅ |
| 499 | 群通知 | ✅ |
| 9999 | 态度更新 | ❌ 跳过 |

## 页面同款流程对照（参考）

网页聊天前端的公开行为与本协议一致：
`xd.init({url:"https://web.im.weibo.com/im"})` → handshake 成功后
`xd.subscribe("/im/"+basicinfo.id)` → `xd.publish("/im/req", ...)` 发送消息。
WebSocket 是否启用由服务端下发的灰度开关控制；协议本身与页面使用同一端点。

## 常见坑

1. **不绑定 clientId 直接订阅 → 403 create_denied**（最易踩）
2. **订阅群频道 → 403**。只订阅自己的 uid 频道，所有群消息都会来
3. HTTP 形态的 Content-Type 必须是 `application/json`
4. connect 响应回来要立刻续一条 connect（否则 170s 后连接静默失效）
5. 多个客户端（网页 + 本工具）可同时在线，互不影响；
   clientId 更换时页面会上报 `client_id_old`，属正常行为


## 证书链处理

`CERTIFICATE_VERIFY_FAILED` 发生在 TLS 校验阶段，尚未完成 WebSocket/CometD 握手。
当服务端缺少中间证书时，`backend/tlschain.py` 执行以下回退：

- 优先使用正常连接；只有缺少颁发者的校验错误才尝试本机缓存和自动补链。
- 无账号信息的 TLS 探测读取公开证书中的 CA 地址，仅允许 DigiCert 的
  `cacerts.digicert.com` / `.cn` 来源，下载统一走官方 `.com` HTTPS，不跟随重定向。
- 检查中间证书的 CA 属性、有效期和签名，再通过实际 TLS 握手验证完整根链和域名。
  不自动信任新根，不关闭校验，也不扩大自定义 CA 文件的信任范围。
- 验证成功后才原子缓存到 `data/certs/webim-chain.json`；缓存过期、损坏或颁发者变化时
  重新获取。证书不随源码或发布包分发；演示版不会触发补链。

补链总等待上限为 45 秒。探测支持直连和普通 HTTP CONNECT 环境代理，遵循
WebSocket 的代理选择；其他代理类型或未支持的 CA 会明确报错，需审核后扩展。
可用 `WEBSOCKET_CLIENT_CA_BUNDLE` 指定本机已有的可信 CA 文件/目录；该设置只作用于
WebSocket。修改环境后需重启服务。持续失败时检查系统时间、CA 环境、代理和服务端证书链。
