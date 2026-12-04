[English](./README.md)

# opencode-idle-compact

OpenCode V2 服务端插件：当用户回到一个长时间空闲、上下文较大的顶层会话并发送新消息时，先请求一次会话压缩（compaction），再由主模型处理这条新消息，避免提示缓存过期后整段大上下文重新写入缓存的费用。

## 选项

- `idleMinutes`：触发压缩所需的空闲分钟数（严格大于此值才压缩），默认 `31`。
- `minTokens`：触发压缩所需的最后一条助手消息输入 token 总量（`input + cache.read + cache.write`，不少于此值才压缩），默认 `60000`。

## 启用方式

在 `~/.config/opencode/opencode.jsonc` 的 `plugins` 中加入本项目目录：

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-idle-compact",
      "options": {
        "idleMinutes": 31,
        "minTokens": 60000
      }
    }
  ]
}
```

如果全部使用默认值，也可以直接写路径字符串。
