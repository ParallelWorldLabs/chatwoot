# 电子名片服务（card-service）

给客服场景用的 H5 电子名片：客户点到名片页能**一键拨号 / 发邮件 / 加企业微信 / 打开在线咨询 / 存到通讯录**，也可以扫码或分享。

它是 `PW-Plugin-Chatwoot` 的配套服务：AI 决定发名片时，插件向本服务要「这条会话该发谁的名片」，然后把名片消息发给客户。

框架只用 Node 内置 `http`；依赖 `qrcode`（生成二维码）与 `sharp`（头像压缩）。

## 功能

| 能力 | 说明 |
| --- | --- |
| 名片页 `GET /c/:id` | 移动端友好的 H5；含拨号、邮件、企业微信、在线咨询、存通讯录（vcf 下载） |
| 短链接 | `/c/:id`；旧式 `/card?id=:id` 仍可用 |
| 二维码 `GET /qr/:id.png` | 名片短链接的二维码（720×720），微信可扫一扫 / 长按识别 |
| vCard `GET /api/public/card/:id/vcf` | 下载 `.vcf` 通讯录 |
| 分享预览 | 注入 `og:title` / `og:description` / `og:image`，微信等平台显示成卡片 |
| 名片管理页 `/admin` | 新建/编辑/删除名片，设为公司默认，下载二维码；管理员可改「归属」 |
| 归属分配 | 「归属」可以是某个人类客服或某个 AgentBot；发卡时插件据此选择名片，并可把会话分配给名片主人 |
| 会话取名片 `GET /api/card/for-conversation/:convId` | 给插件用：查 Chatwoot 会话的负责人，返回其名片；无负责人则返回公司默认 |
| 头像上传 | base64 JSON 上传，存 `public/avatars/` |

## 快速开始

```sh
cp .env.example .env      # 填 token 等
npm install
node server.mjs
```

默认监听 `8400`。用反代挂到 `https://<host>/card-service` 时：

- 设 `CARD_BASE_PATH=/card-service`（服务会剥前缀）
- 设 `CARD_PUBLIC_BASE=https://<host>/card-service`（生成分享链接和二维码）

## 环境变量

见 `.env.example`。要点：

| 变量 | 作用 |
| --- | --- |
| `CARD_BASE_PATH` | 反代子路径，服务内部会剥掉再路由 |
| `CARD_PUBLIC_BASE` | 名片页对外地址前缀（二维码和分享链接都用它） |
| `CHATWOOT_BASE_URL` | 服务端调 Chatwoot API（同机可用 `127.0.0.1`） |
| `CHATWOOT_PUBLIC_URL` | 浏览器加载浮窗 SDK 用，必须是公网 https |
| `CHATWOOT_ADMIN_TOKEN` | 列客服/Bot、写会话自定义字段（bot token 会 403） |
| `CARD_BRIDGE_TOKENS` | 允许调 `for-conversation` 的 token，逗号分隔 |
| `CARD_WEBSITE_TOKEN` | 名片没单独配浮窗 token 时的默认值 |

## 数据与文件

| 路径 | 内容 | 是否入库 |
| --- | --- | --- |
| `data/cards.json` | 名片数据（含真实联系方式） | 否，运行时生成 |
| `public/avatars/*` | 头像照片 | 否，运行时上传 |
| `server.mjs` / `public/*.html` | 代码 | 是 |

首次启动若没有 `data/cards.json`，服务会创建一个空库。

## 部署（macOS launchd 示例）

```xml
<key>EnvironmentVariables</key>
<dict>
  <key>CARD_PORT</key><string>8400</string>
  <key>CARD_BASE_PATH</key><string>/card-service</string>
  <key>CARD_PUBLIC_BASE</key><string>https://chat.example.com/card-service</string>
  <key>CHATWOOT_BASE_URL</key><string>http://127.0.0.1:3000</string>
  <key>CHATWOOT_PUBLIC_URL</key><string>https://chat.example.com</string>
  <key>CHATWOOT_ACCOUNT_ID</key><string>1</string>
  <key>CHATWOOT_ADMIN_TOKEN</key><string>…</string>
  <key>CARD_BRIDGE_TOKENS</key><string>…</string>
  <key>CARD_WEBSITE_TOKEN</key><string>…</string>
</dict>
```

凭据建议放在 launchd 的 `EnvironmentVariables` 或受控的 `.env`，**不要提交**。

## 与插件的配合

```
客户 → Chatwoot → Gateway(插件) → agent 决定发名片
                                   ↓
                        GET /api/card/for-conversation/:convId
                        （带 x-chatwoot-token）
                                   ↓
                        按会话负责人选名片 → 返回 { card, url }
                                   ↓
        插件把「点开我的名片」Markdown 链接发给客户
        并把会话分配给名片主人
```

选卡规则：会话负责人（人 或 AgentBot）→ 归属给它的名片；没有则用「公司默认」名片；再没有用第一张。

## 已知限制

- 名片二维码是**链接二维码**（扫码打开 H5）。vCard 文本二维码在微信里不支持直接识别，所以没采用。
- 微信内置浏览器对 `tel:` 的支持因版本而异，少数安卓会拦；页面同时提供了可复制的号码文本。
- 单进程、数据存 JSON 文件，适合小团队；多人并发编辑名片没有加锁。
