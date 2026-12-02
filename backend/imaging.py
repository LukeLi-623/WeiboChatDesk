# -*- coding: utf-8 -*-
"""图片格式兼容：iPhone 原图 HEIC/HEIF → JPEG。

浏览器（Chromium/Edge）不能解码 HEIC，而微博聊天图片的 `imageType=origin` 往往
就是 iPhone 原图（ftyp heic/mif1），直接转发给 <img> 会加载失败（用户看到空白/破图）。
这里用 pillow-heif 转成 JPEG；依赖缺失或解码失败时返回 None，调用方原样回退。
"""
from __future__ import annotations

import io
import logging

log = logging.getLogger("weibochatdesk.imaging")

# ISO BMFF 品牌：HEIF/HEIC 家族（AVIF 浏览器可原生显示，不转换）
_HEIF_BRANDS = {b"heic", b"heix", b"hevc", b"hevx", b"heim", b"heis",
                b"hevm", b"hevs", b"mif1", b"msf1"}


def is_heif(data: bytes) -> bool:
    """按文件头判断是否 HEIF/HEIC。"""
    return (len(data) >= 12 and data[4:8] == b"ftyp"
            and data[8:12].lower() in _HEIF_BRANDS)


def heic_to_jpeg(data: bytes, quality: int = 88, max_side: int = 4096) -> bytes | None:
    """HEIC/HEIF → JPEG 字节；非 HEIC 或失败返回 None。"""
    if not is_heif(data):
        return None
    try:
        from PIL import Image
        from pillow_heif import register_heif_opener
    except Exception as e:                     # 依赖未装：退回原始字节
        log.warning("HEIC 转换缺少 pillow/pillow-heif：%s", e)
        return None
    try:
        register_heif_opener()
        im = Image.open(io.BytesIO(data))
        im.load()
        if getattr(im, "n_frames", 1) > 1:
            im.seek(0)
        if im.mode in ("RGBA", "LA", "P"):
            im = im.convert("RGBA")
            bg = Image.new("RGB", im.size, (255, 255, 255))
            bg.paste(im, mask=im.split()[-1])
            im = bg
        elif im.mode != "RGB":
            im = im.convert("RGB")
        w, h = im.size
        m = max(w, h)
        if m > max_side:
            r = max_side / float(m)
            im = im.resize((max(1, int(w * r)), max(1, int(h * r))), Image.LANCZOS)
        out = io.BytesIO()
        im.save(out, "JPEG", quality=quality, optimize=True, progressive=True)
        return out.getvalue()
    except Exception as e:
        log.warning("HEIC 转 JPEG 失败: %s", e)
        return None
