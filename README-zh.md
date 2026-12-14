[English](README.md) | 中文

# 适用于 OpenCode 2 的 VibeGuard

这是 [inkdust2021/opencode-vibeguard](https://github.com/inkdust2021/opencode-vibeguard) 的 OpenCode 2 移植版。插件会在会话请求发送给模型之前，将文本中匹配配置的内容替换为会话专属占位符；工具执行前，再把参数中已知的占位符还原为原文。例如，模型看到的是 `__VG_EMAIL_0123456789ab__`，本地工具收到的是实际邮箱地址。

**与 V1 不同，此版本不会在助手输出完成后改写回复。** 如果模型在回复中引用占位符，占位符会保留在会话记录中。OpenCode 2 提供请求和工具钩子，但没有与 V1 的 `experimental.text.complete` 等价、与模型供应商无关的钩子。

## 安装

在项目的 `opencode.jsonc` 中将**此分支仓库**加入 `plugins` 数组，而不是使用上游的 V1 npm 包：

```jsonc
{
  "plugins": ["github:MathiasOdlund/opencode-vibeguard"]
}
```

也可以克隆此仓库，然后在 `plugins` 中指定其**目录**。相对路径从 OpenCode 配置文件所在目录解析，不能指向 `src/index.js`。

```jsonc
{
  "plugins": ["./opencode-vibeguard"]
}
```

## 配置

未找到启用的配置时，插件不执行脱敏。可先在运行 OpenCode 的项目根目录创建 `vibeguard.config.json`，用虚构值测试：

```json
{
  "enabled": true,
  "patterns": {
    "keywords": [{ "value": "demo-private-address", "category": "PRIVATE" }]
  }
}
```

查找顺序：`OPENCODE_VIBEGUARD_CONFIG`、`./vibeguard.config.json`、`./.opencode/vibeguard.config.json`、`~/.config/opencode/vibeguard.config.json`。正则、内置规则、排除项、自定义前缀及映射上限见[配置示例](./vibeguard.config.json.example)。不要提交含有真实密钥的配置文件。

Keep secret keywords outside the repository in `~/.config/opencode/vibeguard.local.json` (replace this placeholder locally; never commit the real value):

```json
{
  "patterns": {
    "keywords": [{ "value": "REPLACE_WITH_YOUR_SECRET", "category": "SECRET" }]
  }
}
```

Its `patterns.keywords`, `patterns.regex`, and `patterns.exclude` arrays append to the first main config. Other local settings, including `builtin` and `enabled`, are ignored. The local file alone does not enable the plugin; missing or invalid local files are silently ignored.

在服务进程的环境中设置 `OPENCODE_VIBEGUARD_DEBUG=1`，或在插件配置中加入 `"debug": true`，即可记录启用状态、主配置和本地配置路径、规则数量和命中次数，不记录规则值或匹配的原文。

## 保护范围

- 脱敏针对发给模型的会话请求，不改写数据库。用户输入和工具输出仍可能以明文保存在本机。规则作用于消息和系统文本，以及支持的工具数据中的字符串值，不处理 JSON 键名、工具定义、认证请求头或附件的二进制内容。
- 工具会收到还原后的明文，并可能保存或传输它。请保留 OpenCode 权限限制，只使用可信工具。此插件不是网络过滤器。
- 占位符映射仅保存在当前会话的内存中。插件重启、卸载、映射过期或超出容量后，旧占位符可能无法还原。
- 正常的上下文压缩使用脱敏后的历史记录。如果上一次压缩生成的检查点包含需要脱敏的内容，OpenCode 2.4.3 可能在钩子执行后重新读取原文；此时插件会停止压缩，避免发送明文。
- 钩子仅覆盖 OpenCode **会话**发起的模型调用，不处理其他插件发起的无会话生成请求或供应商专用的不透明元数据。

V2 接口详见 OpenCode [服务端钩子](https://opencode.ai/docs/build/plugins/server)和[插件迁移指南](https://opencode.ai/docs/build/plugins/migrate-v1)。

## 测试

```sh
npm test                             # 单元测试
node --test integration/opencode.mjs  # 需要在 PATH 中安装 OpenCode 2.4.3
```

集成测试启动独立的 OpenCode 服务和仅监听本机的模拟模型服务，核对首次请求、工具执行后的请求、标题生成、临时生成、上下文压缩及压缩后下一轮对话的原始请求内容。模型只能看到文件名的占位符，但真实的 `read` 工具必须能打开原文件。测试也会验证：若旧检查点含有敏感值，再次压缩会在请求发出前停止。测试不需要模型服务账号。
