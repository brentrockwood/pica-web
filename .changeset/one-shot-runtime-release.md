---
"@jmfederico/pi-web": patch
---

Release the runtime of plugin-dispatched one-shot conversations, such as scheduled task runs, once their initial turn has settled and they are idle. This stops stdio MCP server processes from accumulating under the session daemon; the conversation stays listed with its unread result and reopens on demand.
