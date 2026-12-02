"""构建时打补丁：MCP 工具注册时遵守已持久化的停用名单（inactivated_llm_tools）。

上游 v4.29.4 的问题：停用名单只在插件加载时应用（star_manager），MCP 工具每次连接都
以 active=True 重新注册，所以在 WebUI/API 里停用的 MCP 工具重启或重连后会悄悄恢复。

锚点必须原样命中一次，否则构建失败——升级上游版本后代码变了，要重新审一遍这个补丁。
"""
import sys

PATH = "/AstrBot/astrbot/core/provider/func_tool_manager.py"

ANCHOR = """            for tool in mcp_client.tools:
                func_tool = MCPTool(
                    mcp_tool=tool,
                    mcp_client=mcp_client,
                    mcp_server_name=name,
                )
                self.func_list.append(func_tool)
"""

PATCHED = """            # [local patch] 遵守持久化的停用名单，见 /patches/mcp_respect_inactive.py
            inactivated_llm_tools = await sp.get_async(
                "global", "global", "inactivated_llm_tools", []
            )
            for tool in mcp_client.tools:
                func_tool = MCPTool(
                    mcp_tool=tool,
                    mcp_client=mcp_client,
                    mcp_server_name=name,
                )
                if func_tool.name in inactivated_llm_tools:
                    func_tool.active = False
                self.func_list.append(func_tool)
"""

src = open(PATH, encoding="utf-8").read()
n = src.count(ANCHOR)
if n != 1:
    sys.exit(f"patch anchor matched {n} times in {PATH}; upstream changed, review the patch")
open(PATH, "w", encoding="utf-8").write(src.replace(ANCHOR, PATCHED))
print("patched", PATH)
