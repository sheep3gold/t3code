"""把高风险 MCP 工具在 AstrBot 全局停用。幂等，cron 每 5 分钟跑一次。

为什么需要：AstrBot v4.29.4 的工具停用名单（inactivated_llm_tools）只对插件工具生效，
MCP 工具每次重连（容器重启、MCP 断线重连）都会恢复成启用。人格 group-assistant 的
白名单才是主防线，这里是第二层。
"""
import astr

DENY = [
    "ocr_search_books", "ocr_convert_book", "ocr_convert_url", "ocr_task_status",
    "ocr_task_markdown", "ocr_quota", "tts_speak", "tts_job", "tts_task_status",
    "media_save_douyin", "media_task_status", "media_saved_list",
    "asr_job", "asr_task_status", "image_ops", "image_process", "recipe_retry",
    "xhs_login", "xhs_login_finish", "xhs_tutorial", "xhs_task_status",
    "create_knowledge_base", "add_knowledge", "delete_knowledge",
]

if __name__ == "__main__":
    t = astr.token()
    c, r = astr.call("GET", "/api/v1/tools", token=t)
    tools = r["data"] if isinstance(r["data"], list) else r["data"]["tools"]
    active = {x["name"] for x in tools if x["active"]}
    fixed = [n for n in DENY if n in active
             and astr.call("PATCH", f"/api/v1/tools/{n}/enabled", {"enabled": False}, t)[0] == 200]
    if fixed:
        print("re-disabled:", ",".join(fixed))
