# -*- coding: utf-8 -*-
"""微博群聊「引用回复」文本解析。

格式：
    「被引用消息」- - - - -（分隔行）实际发言
    多级嵌套：外层 「 包裹整个被引用消息（其内部再含自己的「」+分隔行结构）。
    作者前缀：@某人的屏幕名:<他当时说的话>  —— 出现在某层的开头时，表示该层
    消息的作者是某人（展示时剥离前缀并作为作者标签）。

解析原则（与既有项目文档一致）：
    从外到内逐层解析，每层“分隔行之后”是该层发送者的话。
    最外层（本消息）的 own 即当前发送者的实际发言——这部分必须准确。
"""
from __future__ import annotations

import re

# 分隔行：整行由 >=3 个连字符（可含空格）组成
_SEP_LINE = re.compile(r"^\s*[-–—](\s*[-–—]){2,}\s*$")
# 作者前缀：@名字:  或  @名字：
_AUTHOR_PREFIX = re.compile(r"^@([^\s:：@]{1,30})[:：]\s*")
# 匹配开头到第一个分隔行（含其后换行）
_TOP_SEP = re.compile(r"\r?\n?\s*[-–—](\s*[-–—]){2,}\s*\r?\n?", re.M)

MAX_DEPTH = 8


def _match_bracket(text: str) -> int:
    """若 text 以「开头，返回与之匹配的」的位置；否则 -1。"""
    if not text.startswith("「"):
        return -1
    depth = 0
    for i, ch in enumerate(text):
        if ch == "「":
            depth += 1
        elif ch == "」":
            depth -= 1
            if depth == 0:
                return i
    return -1


def _split_first_sep(text: str):
    """把 text 在第一个分隔行处切为 (前段, 后段)。找不到返回 (text, None)。"""
    m = _TOP_SEP.search(text)
    if not m:
        return text, None
    return text[: m.start()], text[m.end():]


def _strip_author(text: str):
    """剥离 @某人: 作者前缀。返回 (author, rest)。"""
    m = _AUTHOR_PREFIX.match(text)
    if m:
        return m.group(1), text[m.end():]
    return "", text


def _parse_level(text: str, depth: int):
    """解析“一层被引用的消息”。返回 {text, author, quote} 或 None。

    一层消息的文本 = [@作者:]「更内层」\n分隔\n该层发言
                     或 [@作者:]该层发言（无内层）
    """
    if depth > MAX_DEPTH:
        return {"text": text.strip(), "author": "", "quote": None}

    text = text.strip("\r\n")
    author, body = _strip_author(text.strip())
    body = body.lstrip()

    if body.startswith("「"):
        close = _match_bracket(body)
        if close >= 0:
            inner = body[1:close]
            rest = body[close + 1:]
            head, tail = _split_first_sep(rest)
            if tail is not None:
                own = tail.strip("\r\n").strip()
                nested = _parse_level(inner, depth + 1)
                if own:
                    # 该层自己又有发言：显示为 text=own + 内层引用
                    return {"text": own, "author": author, "quote": nested}
                # 无自己发言，纯转载内层
                return nested
            # 「」之后无分隔行
            rest_clean = rest.strip()
            if not rest_clean:
                # 纯引用（无回复）
                return _parse_level(inner, depth + 1)
            # 「」后跟普通文字（少见）：文本 = inner + 后文
            nested = _parse_level(inner, depth + 1)
            return {"text": rest_clean, "author": author, "quote": nested}
    # 无内层
    return {"text": body.strip(), "author": author, "quote": None}


def parse_message_text(text: str) -> dict:
    """解析一条消息文本。

    返回:
        {"own": 当前发送者的实际发言, "quote": 被引用消息链 | None}
        quote 结构: {"text": 被引用者的话, "author": 作者名或"", "quote": 更内层...}
    """
    if not text or not text.lstrip().startswith("「"):
        return {"own": text or "", "quote": None}

    t = text.lstrip()
    close = _match_bracket(t)
    if close < 0:
        # 括号不闭合（可能被截断）——按分隔行退化解析
        head, tail = _split_first_sep(t)
        if tail is not None and tail.strip():
            return {"own": tail.strip("\r\n").strip(),
                    "quote": _parse_level(head, 1)}
        return {"own": text, "quote": None}

    inner = t[1:close]
    rest = t[close + 1:]
    head, tail = _split_first_sep(rest)
    if tail is None:
        rest_clean = rest.strip()
        if not rest_clean:
            # 本消息整条都是引用（无自己的发言）
            return {"own": "", "quote": _parse_level(inner, 1)}
        # 「」之后紧跟文字且无分隔行 → 视为“引用 + 紧跟发言”
        return {"own": rest_clean, "quote": _parse_level(inner, 1)}

    own = tail.strip("\r\n").strip()
    return {"own": own, "quote": _parse_level(inner, 1)}


# ── 便捷渲染辅助（给未来导出/摘要用）────────────────────────


def flatten_quote(quote: dict | None) -> list[dict]:
    """把引用链摊平成列表 [最内层...最外层]，供导出用途。"""
    out = []
    while quote:
        out.append({"text": quote.get("text", ""), "author": quote.get("author", "")})
        quote = quote.get("quote")
    return out
