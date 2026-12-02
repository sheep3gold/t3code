# AstrBot 钉钉群聊 bot 部署方案（124）

状态：**已上线** 2026-11-01 07:00。钉钉机器人 t3bot（适配器 dingtalk_uxll，Stream 模式），私聊与群聊 @ 均实测可用。
配置全部经管理 API 完成，脚本见 astr.py；凭据在 secrets/（0700）。模型走模型网关 appKey astrbot-v2；Milvus 用专属 key（101 milvus-api.env 的 API_KEYS 第二项，备份 .bak-astrbot-20261101；撤销=删掉该项并重启 milvus-api）。镜像固定 v4.29.4。

2026-11-01 补充：语音朗读已接 tool-hub，使用本地 `tts_speak_with_voice`，不再是只给服务器路径的 MCP `tts_speak`。ASR 国内 OSS 示例实测通过。检索已限制每题最多三次（实测回答 10–15 秒）。

## 语音插件

源码 `plugins/tts_voice/`，compose 单独挂到 `/AstrBot/data/plugins`；不要改容器运行时生成的副本。改源码后 `sudo docker compose up -d`，再跑容器内测试。MCP `tts_speak` 已全局停用，人格只开放 `tts_voices` 和本地桥接工具。

- 同步调用 tool-hub，用服务端保存的 MCP token 下载音频，不向模型暴露 token、本地路径或上游响应体。
- 每次朗读 1–600 字，按标点切 ≤180 字段；逐段等待钉钉回执后才发下一段。CPU 引擎约每字 0.37 秒墙钟，600 字会超过网页 smoke 的 170 秒上限，不代表失败。
- 单服务一个朗读锁，不排队；同一 agent 消息只合成一次，防重复扣资源/重复发语音。不是多副本限流。
- 钉钉直接调适配器同款 OGG 上传、`sampleAudio` 接口；检查 HTTP、应用错误码、无效接收人与 `processQueryKey`。不能复用上游 Record 分支：它吞掉上传/发送异常，会造成”已发出”的假成功。
- WebChat 返回可播放 record 附件；钉钉真实客户端播放仍需群里人工验收。不要仅看 WebChat 成功就说钉钉实测通过。
- 超时：调用 tool-hub 单次 110s（低于 AstrBot 的 120s per-yield 限制），tool-hub 内部对 429 引擎忙已重试 3 次（2s/5s/8s 退避），插件不再额外重试，直接返回”语音引擎正忙，请稍后重试”。
- 测试 `tests/test_tts_voice.py`（20 项）。容器里有 pytest，不要在宿主虚拟环境猜 AstrBot API：

```sh
sudo docker exec astrbot mkdir -p /tmp/tts-voice-verification
sudo docker cp plugins/tts_voice astrbot:/tmp/tts-voice-verification/
sudo docker cp tests/test_tts_voice.py astrbot:/tmp/tts-voice-verification/
sudo docker exec -e PYTHONPATH=/tmp/tts-voice-verification:/AstrBot \
  astrbot python3 -m pytest -q /tmp/tts-voice-verification/test_tts_voice.py
```

`enable_voice.py` 先备份人格，再只改工具名单和朗读说明，运行后必须 GET 复核。`harden.py` 额外停用 MCP `tts_speak`。`smoke.py tts` 验证完整 agent→合成→WebChat 音频链路；`tts_long` 是长音频测试（约两分钟），`tts_bad_voice` 检查错误处理和防重复。

**本地补丁**：上游 v4.29.4 的全局工具停用对 MCP 工具不持久（重连即恢复）。已用 patches/mcp_respect_inactive.py 在构建时修复（Dockerfile，镜像 astrbot-local:v4.29.4-p1），2026-11-01 实测重启与 MCP 重连后停用状态保持。升级上游：改 Dockerfile 的 FROM 后 `docker compose build && docker compose up -d`；补丁锚点不匹配会让构建失败，需重新审补丁。harden.py 仍由 crontab 每 5 分钟跑，作为兜底与报警：secrets/harden.log 出现 re-disabled 说明补丁失效。主防线仍是人格 group-assistant 的白名单。

## 目标

在钉钉群里 @ 机器人提问，它结合群聊上下文回答，必要时调用 tool-hub（抓网页、转写、看图、TTS、抖音菜谱）和 Milvus（检索知识库）。

## 架构

```
钉钉群 ──@──▶ 钉钉开放平台 ◀══ Stream 长连接（出站 wss）══ AstrBot 容器（124）
                                                          │
                       ┌──────────────────────────────────┼─────────────────────┐
                       ▼                                  ▼                     ▼
           tool-hub MCP（tailnet）             Milvus MCP（公网 https）      LLM API
   http://100.65.172.61:8770/mcp/          https://milvus.zxytech.cn/mcp   （你选的模型服务）
```

钉钉 Stream 模式由 AstrBot 主动连出去，**不需要公网入口、子域名、nginx、证书**。管理后台只绑 127.0.0.1:6185。

## 对 124 的影响

| 项                           | 改动                                          | 可逆性                     |
| ---------------------------- | --------------------------------------------- | -------------------------- |
| Docker                       | 新增一个容器 `astrbot`，内存上限 1G、CPU 1 核 | `docker compose down` 即停 |
| 端口                         | 127.0.0.1:6185（部署前要确认没被占用）        | 随容器释放                 |
| 磁盘                         | `/home/ubuntu/workspace/astrbot-deploy/data`  | 删目录即清                 |
| nginx / systemd / /etc / DNS | **不动**                                      | —                          |

## 部署步骤

1. **部署前检查**（只读）：`docker --version`、`ss -ltnp | grep 6185`、`free -h`。
2. **起容器**：`cd /home/ubuntu/workspace/astrbot-deploy && sudo docker compose up -d`，再用 `docker logs astrbot` 取初始密码。
3. **登录后台**：在本机执行 `ssh -L 6185:127.0.0.1:6185 124`，浏览器打开 http://127.0.0.1:6185，第一件事是改密码。
4. **接模型**：在「接入 AI」里填模型服务的 API key。必须选支持工具调用的模型，否则 MCP 用不上。
5. **接钉钉**：在「机器人 → 创建 → 钉钉 → 扫码一键创建」里操作，钉钉开放平台的事件订阅选「Stream 模式推送」，然后发布版本，再把机器人拉进群。这一步要钉钉组织管理员权限。
6. **接 MCP**（插件 → MCP → +，传输方式选 Streamable HTTP）：
   ```json
   {
     "transport": "streamable_http",
     "url": "http://100.65.172.61:8770/mcp/",
     "headers": { "X-Tool-Token": "<tool-hub token>" },
     "timeout": 60,
     "sse_read_timeout": 600
   }
   ```
   ```json
   {
     "transport": "streamable_http",
     "url": "https://milvus.zxytech.cn/mcp",
     "headers": { "Authorization": "Bearer <milvus key>" },
     "timeout": 30
   }
   ```
   key 由你在后台网页里填，不经过我。
7. **建一个「群聊助手」人格**（见下一节），并设成钉钉会话的默认人格。私有群可放开全部工具；公共群必须做白名单。
8. **验收**：在群里依次 @ 机器人发 `/help`，再发一个网页链接让它总结，再问一个 ops_notes 里有的问题。

## 工具白名单（公共群必须做）

公共群里任何人都能 @ 它，默认人格会开放**全部**工具，所以必须自定义人格做限制。

| 开放                                                                                                                                                                    | 不开放（原因）                                                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Milvus：`search_knowledge`、`list_knowledge_bases`                                                                                                                      | `add_knowledge`、`delete_knowledge`、`create_knowledge_base`（群成员能借它写入或删除你的知识库）                                                                                          |
| tool-hub：`web_fetch`、`asr_transcribe`、`vision_extract`、`vision_presets`、`tts_voices`、`recipe_from_douyin`、`recipe_task_status`；本地插件：`tts_speak_with_voice` | MCP `tts_speak`（已换本地语音桥接）、`ocr_*`（消耗 MinerU 每日额度）、`media_save_douyin`（会写 NAS）、`xhs_*`（默认关闭，扫码流程未验证）、`tts_job`、`asr_job`（长任务，占 124 的 CPU） |
| AstrBot：不开「使用电脑能力」和 Agent 沙箱                                                                                                                              | 否则群成员能在容器里执行代码                                                                                                                                                              |

私有群可放开全部工具（见 enable_all_tools.py）。更稳妥的做法是给 AstrBot 单独申请一把 Milvus key，日后要撤销时不影响别的调用方。milvus-api 支持配置多把 key（逗号分隔）；它是否支持只读 key，我没有查证。

## 已知限制

- **钉钉适配器（v4.15.0 文档）只能接收文本和图片**，不能接收语音、视频、文件。所以「发一段语音让它转写」在钉钉里行不通，只能发音视频的链接。看图抽字段（`vision_extract`）可以用。
- **tool-hub 地址已实测**：100.65.172.61 是 124 自己的 tailnet IP，容器经 docker 网桥可达，ASR 与 TTS 都已验证。
- **群聊上下文**：AstrBot 默认只看 @ 它的那条消息和它自己参与过的对话，是否能读取群里此前的消息要看配置。这一项在部署后实测。
- **AGPL-3.0**：自己用没问题；改了代码再对外提供服务，需要公开修改。
- **`latest` 标签**：首次部署后要固定成具体版本，避免容器重建时被动升级。

## 回滚

```
cd /home/ubuntu/workspace/astrbot-deploy && sudo docker compose down
rm -rf data            # 可选，会清掉配置和聊天记录
```

最后在钉钉开放平台删除应用，并撤销给它的 Milvus key。
