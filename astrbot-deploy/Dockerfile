# 上游 v4.29.4 + 本地补丁。升级：改 FROM 的版本号后重新 build；补丁锚点不匹配会让构建失败。
FROM m.daocloud.io/docker.io/soulter/astrbot:v4.29.4
COPY patches/mcp_respect_inactive.py /patches/mcp_respect_inactive.py
RUN python /patches/mcp_respect_inactive.py \
 && python -m py_compile /AstrBot/astrbot/core/provider/func_tool_manager.py
