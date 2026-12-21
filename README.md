# review-batch-labeler

一个免费、开源、**零第三方依赖**的命令行工具：把 CSV 里的商品评论、用户反馈或客服工单逐条交给任意 OpenAI Chat Completions 兼容接口分类，输出带 AI 标签的新 CSV 和一份汇总统计。适合独立开发者、小电商和小团队做批量反馈初筛。

> **维护者说明：** 本项目由「神域算力平台」站长维护和自荐。工具不绑定供应商，`AI_BASE_URL`、`AI_MODEL`、`AI_API_KEY` 可换成任何兼容服务；下文提供神域示例，也有通用用法。

在线介绍页（含两款工具与实测摘要）：https://wssm401087.github.io/md-batch-translate/

同系列另一个免费工具：[md-batch-translate](https://github.com/wssm401087/md-batch-translate)，用于把整个目录的 Markdown／TXT 批量翻译，保留代码块和链接，支持缓存续跑。

## 它做什么

每条非空文本返回三类结构化标签：

```json
{
  "sentiment": "mixed",
  "topics": ["物流", "续航", "客服"],
  "urgent": false
}
```

- `sentiment`：`positive`／`neutral`／`negative`／`mixed`。
- `topics`：从你给的标签列表中选 1–3 个，必须精确匹配列表，不能自创标签。
- `urgent`：只有明确的安全风险、威胁、欺诈、严重伤害或强烈升级诉求才算 `true`，避免把普通差评全标成紧急。

输出 CSV 保留原列，并追加：

| 列 | 含义 |
|---|---|
| `ai_sentiment` | 情感标签 |
| `ai_topics` | 主题标签，多个用分号分隔 |
| `ai_urgent` | `true`／`false` |
| `ai_status` | `ok`／`error`／`empty` |
| `ai_error` | 失败原因；成功或空文本为空 |

同时可选导出 JSON 汇总：各情感数量、各主题命中数、紧急数量、API 调用次数、缓存命中、格式重试次数、输入／输出 token 总量。

## 特性

- **零第三方依赖**：Node.js 18.17+ 内置能力，无需安装依赖或编译。
- **CSV 友好**：支持 UTF-8 BOM、带引号的逗号、双引号转义、字段内换行；输出 UTF-8 BOM，方便 Excel 打开中文。
- **严格校验模型输出**：不是合法 JSON、情感值不对、主题不在允许列表、`urgent` 不是布尔值，都算失败并重试，不会把错标签混进成功数据。
- **中断可续跑**：合法分类结果按内容哈希缓存；失败或空文本不写成功缓存。重跑只请求尚未成功的行。
- **保留失败现场**：格式或 API 最终失败的行仍保留在输出 CSV，标记 `error` 和原因，方便人工复核；有失败时退出码为 1。
- **并发与有限重试**：可配并发数；超时、HTTP 429、5xx 指数退避重试；格式错误有单独重试次数。
- **密钥不落盘**：只从环境变量 `AI_API_KEY` 读取，不打印、不进缓存或输出。
- **小样本可限量**：`--limit 20` 先花很少的钱试跑，再决定是否全量。

## 环境要求

- Node.js **18.17 或更新版本**。
- 不需要安装任何 npm 依赖。

```bash
node --version
node bin/review-batch-labeler.mjs --help
npm test
```

## 快速开始

### 1. 准备 CSV

至少有一列存放文本，且表头不能与输出保留列重名。示例：

```csv
id,review,source
1,"物流很快，包装完好，但电池半天就没电了，客服也一直没回复。",demo
2,"收到货了，质量很好，下次还会买。",demo
```

仓库自带一份合成示例 [`examples/reviews.example.csv`](./examples/reviews.example.csv)，不含真实用户数据。

### 2. 用免费 GPT 分组小样本试跑

先在 [神域算力平台](https://mysuanli.top/register) 注册并创建属于目标分组的 API 密钥。站点目前有「免费gpt」分组，含 `gpt-6-astra`、`gpt-6.1-sol`；据站长说明，上游有每日额度限制，北京时间次日凌晨 3 点重置，免费上游不保证可用性与质量。先用 `--limit` 很小的样本试，重要结果人工复核。

**PowerShell：**

```powershell
$env:AI_BASE_URL = "https://mysuanli.top/v1"
$env:AI_MODEL = "gpt-6.1-sol"
$env:AI_API_KEY = "你的密钥"

node .\bin\review-batch-labeler.mjs `
  --input .\examples\reviews.example.csv `
  --text-column review `
  --out .\labeled.csv `
  --summary .\summary.json `
  --topics "物流,质量,续航,客服,价格,其他"

Remove-Item Env:AI_API_KEY
```

**bash / zsh：**

```bash
export AI_BASE_URL="https://mysuanli.top/v1"
export AI_MODEL="gpt-6.1-sol"
export AI_API_KEY="你的密钥"

node ./bin/review-batch-labeler.mjs \
  --input ./reviews.csv \
  --text-column review \
  --out ./labeled.csv \
  --summary ./summary.json \
  --topics "物流,质量,续航,客服,价格,其他"

unset AI_API_KEY
```

`--topics` 可按业务修改，也可以传中文逗号。模型偶尔把边界评论（例如只陈述“已收到还没用”）判得偏正面或偏负面；正式使用前请对分层抽样人工复核，必要时调整标签定义或换更强模型。

### 3. 换成任意兼容服务

```bash
export AI_BASE_URL="https://your-provider.example/v1"
export AI_MODEL="your-model-name"
export AI_API_KEY="your-key"

node ./bin/review-batch-labeler.mjs --input ./reviews.csv \
  --text-column review --out ./labeled.csv --topics "billing,bug,feature,other"
```

神域的主推分组也可使用：把密钥建在对应分组下并填该分组模型名，例如 `deepseek-v4.1-flash`。实际模型、价格、限额以 [模型广场](https://mysuanli.top/model-plaza) 和站内公告为准。其他分组目前需预约恢复，不作为默认推荐。

## 常用参数

| 参数 | 作用 |
|---|---|
| `--input <file.csv>` | 输入 CSV |
| `--text-column <name>` | 要分类的文本列名，必填 |
| `--out <file.csv>` | 输出 CSV；已存在时默认拒绝覆盖，`--force` 才覆盖 |
| `--topics "物流,质量,客服,其他"` | 允许的主题标签列表 |
| `--summary <file.json>` | 可选导出汇总 JSON |
| `--limit 20` | 只处理前 20 条数据行，用于低成本试跑 |
| `--concurrency 3` | 并发数，默认 3；上游限流时调低 |
| `--retries 3` | 超时、429、5xx 重试次数 |
| `--format-retries 2` | 模型输出格式或标签不合法时的额外尝试次数；默认总共最多 3 次 |
| `--timeout-ms 120000` | 单次请求超时 |
| `--max-tokens N` | 可选输出上限；推理模型请留足空间，默认不发送该字段 |
| `--temperature 0.2` | 可选；默认不发送 |
| `--cache-dir .review-labeler-cache` | 本地缓存目录；`--no-cache` 禁用 |
| `--quiet` | 不打印进度和汇总，错误仍在 stderr |

运行 `--help` 查看完整说明。

## 输出与状态

- `ai_status=ok`：模型输出通过严格校验，已写入标签，并已缓存。
- `ai_status=empty`：原文本为空或只有空白，没有调用 API。
- `ai_status=error`：API 最终失败，或多次输出仍不合规；`ai_error` 记录截断后的原因。该行不计入已成功标签，重跑时会再次尝试。
- 只要有一行 `error`，工具最终退出码为 `1`，但会保留所有行和已成功行的标签。自动化流程可据此决定是否继续。

建议把 `--summary` 的统计只当“模型给出的标签分布”，不是业务事实。尤其是 `urgent=true` 的工单应进入人工复核，不应直接当作自动处置依据。

## 成本、速度与隐私

- 每条非空文本单独一次分类请求，输入提示词也计 token。大批量前先 `--limit 20`，根据真实用量估算预算。
- 输出 token 包含模型推理 token；卡得很小的 `max_tokens` 可能导致空内容或截断。默认不设上限。
- 缓存保存原文本的哈希键和标签结果，不保存文本原文；缓存仍可能通过标签泄露有限信息，已列入 `.gitignore`。
- 文本会发送给你配置的 API 服务商。不要分类密码、支付卡号、完整身份证号、密钥等敏感信息；真实用户评论请先脱敏并确认你有权处理。
- API Key 只放在请求头，不打印、不写缓存、不出现在输出 CSV。
- 免费模型上游不保证稳定与质量；本文与代码均不承诺任何第三方的价格、效果或可用性。

## 真实冒烟记录

- 自动测试 **5/5 通过**：覆盖带引号／换行 CSV、表头与字段校验、模型输出 JSON／标签／类型校验、格式错误重试、缓存复用和汇总统计。
- 用免费 GPT 的 `gpt-6.1-sol` 对 5 条合成示例评论实跑：5 条全部合法输出，0 条失败；约 12.3 秒，服务端报告输入 1032／输出 357 token。四条明确评价的情感符合预期，只说“刚收到还没拆封，先放着周末再试”的中性陈述经过明确提示词定义后标为 `neutral`，带“冒烟、太危险”的评论标为 `negative` 且 `urgent=true`。
- 这只是无真实业务标注的五条合成样例，不能当作准确率、召回率或生产效果证明。

## 开发与测试

```bash
npm run check
npm test
```

测试使用本机模拟接口，不访问外网、不需要密钥。

## License

[MIT](./LICENSE)。欢迎 issue、fork 和 PR；不要求使用任何特定 API 供应商。
