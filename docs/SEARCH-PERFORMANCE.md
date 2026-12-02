# 搜索性能（子串匹配 + 覆盖索引）

> 结论：子串搜索（`LIKE '%词%'`）在本地 SQLite 上靠
> `idx_msg_search(gid, created_at, id, text, sender_id)` 覆盖索引 + 提前 `LIMIT`
> 收敛。有命中的查询通常几毫秒到几十毫秒；零命中/极低命中需要扫完索引，
> 耗时随数据量近似线性增长。本文只给出**合成数据**的测法与口径，不引用任何
> 真实聊天库的规模或统计。

## 搜索实现

`backend/store.py: search()` 的 SQL（`_search_sql()` 构造，测试直接复用）：

```sql
SELECT id FROM messages INDEXED BY idx_msg_search
WHERE text LIKE '%关键词%' ESCAPE '\\' AND gid IN (?,?)
  [AND sender_id = ?] [AND created_at >= ? ...]
ORDER BY created_at DESC, id DESC LIMIT 50
```

- **语义是子串包含**：搜「纠缠的实」能命中「量子纠缠的实验结果」；这是用户习惯（搜片段）。
- 库里有 `messages_fts`（FTS5，`content=messages`），但**本工具的搜索不走它**。
- 关键词查询钉住 `idx_msg_search`：`LIKE` 仍然逐行比，但只在索引里比，不回主表读
  `raw_json`。索引不存在时 `_q()` 自动去掉提示，查询照常（退化为旧行为）。

## 为什么不走 FTS5

| 方案 | 语义 | 说明 |
| --- | --- | --- |
| `LIKE '%词%'` + 覆盖索引 | 子串，词中间也能命中 | 有命中时提前停；零命中扫索引 |
| FTS5 `MATCH '"量子纠缠"'` | 分词/短语，**搜不到片段** | 默认 `unicode61` 把整串汉字当一个 token |

FTS5 默认分词把一整串汉字当一个 token，「量子纠缠」搜不到「量子纠缠的实验结果」。
要保留子串语义只能用 trigram 分词器，而中文短词（2 字，如「哈哈」）短于 trigram
的 3 字符窗口，仍然走不了索引；trigram 索引体积也会明显变大。
所以方案定为「子串语义 + 覆盖索引」，不引 FTS。

## 测法与口径

- 数据：`tests/test_search_plan.py` 现场生成**合成消息**（默认单群 10 万条，
  `WCD_PERF_ROWS` 可放大）。文本、发送者、时间戳全部随机生成，不含真实聊天内容。
- 计数口径：`store.search()` 端到端（含二次取行 `_fetch_rows` 与富化），多次取最小值。
- 缓存：热缓存；冷缓存/机械盘会更慢。
- 机器差异、SQLite 版本、磁盘都会影响绝对值，以下只用于判断数量级与回归是否变慢。

## 合成库参考结果

10 万条、加索引后（CI 口径）：

| 场景 | 耗时 |
| --- | --- |
| 高命中关键词（取 50 条即停） | 5~8 ms |
| 关键词 + 成员 | ~65 ms |
| 关键词 + 日期 | ~6 ms |
| 仅成员 + 日期 | ~8 ms |

查询计划应显示 `USING COVERING INDEX idx_msg_search`（无关键词时仍可能用
`idx_msg_gid_ctime`）。百万级合成数据下，有命中的查询仍在几十毫秒内；
零命中/极低命中的全索引扫描会随行数线性增长，这是子串语义的固有代价。

## 怎么读结果

- **有命中的查询很快**：`ORDER BY created_at DESC LIMIT 50` 顺着覆盖索引从新到旧扫，
  凑够 50 条就停。
- **零命中/极低命中是最坏情况**：必须把目标群的所有索引条目 LIKE 一遍。
- **HTTP 端到端通常比进程内慢**：服务进程同时跑实时推送/媒体下载，磁盘 I/O 有竞争；
  `limit` 越小越快，说明耗时随「要扫多少行」增长，不是固定开销。
- **合并视图**（多个 gid）规划器用 `SEARCH ... USING COVERING INDEX idx_msg_search`
  + 临时排序，但只在索引里做，不再回主表。

## 复现方法

```bat
:: 10 万条合成数据（约 20 秒）
.venv\Scripts\python.exe -m unittest tests.test_search_plan -v

:: 100 万条合成数据（主要时间在造数据）
set WCD_PERF_ROWS=1000000 && .venv\Scripts\python.exe -m unittest tests.test_search_plan -v
```

测试同时回归**子串语义**：搜「纠缠的实」（词中间片段）必须命中，按成员筛选必须真的过滤。
