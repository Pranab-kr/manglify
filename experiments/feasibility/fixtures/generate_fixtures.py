"""Deterministic synthetic fixture generator for Manglify Phase 0 feasibility."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFont

FEASIBILITY_DIR = Path(__file__).resolve().parent.parent
if str(FEASIBILITY_DIR) not in sys.path:
    sys.path.insert(0, str(FEASIBILITY_DIR))

from manifests import load_manifest  # noqa: E402

WINDOWS_FONTS_DIR = Path("C:/Windows/Fonts")
LINUX_FONT_DIRS = (
    Path("/usr/share/fonts"),
    Path("/usr/local/share/fonts"),
    Path.home() / ".local" / "share" / "fonts",
)

WINDOWS_FONT_CANDIDATES: dict[str, tuple[str, ...]] = {
    "ja": ("YuGothB.ttc", "YuGothM.ttc", "msgothic.ttc"),
    "ko": ("malgunbd.ttf", "malgun.ttf"),
    "zhs": ("msyhbd.ttc", "msyh.ttc", "simsun.ttc"),
    "zht": ("msjhbd.ttc", "msjh.ttc", "mingliub.ttc"),
    "en": ("arialbd.ttf", "arial.ttf", "segoeui.ttf"),
}

LINUX_FONT_CANDIDATES: dict[str, tuple[str, ...]] = {
    "ja": (
        "NotoSansCJK-Bold.ttc",
        "NotoSansCJK-Regular.ttc",
        "NotoSansJP-Bold.otf",
        "NotoSansJP-Regular.otf",
        "IPAGothic.ttf",
        "ipag.ttf",
    ),
    "ko": (
        "NotoSansCJK-Bold.ttc",
        "NotoSansCJK-Regular.ttc",
        "NotoSansKR-Bold.otf",
        "NanumGothicBold.ttf",
        "NanumGothic.ttf",
    ),
    "zhs": (
        "NotoSansCJK-Bold.ttc",
        "NotoSansCJK-Regular.ttc",
        "NotoSansSC-Bold.otf",
        "wqy-zenhei.ttc",
        "wqy-microhei.ttc",
    ),
    "zht": (
        "NotoSansCJK-Bold.ttc",
        "NotoSansCJK-Regular.ttc",
        "NotoSansTC-Bold.otf",
        "wqy-zenhei.ttc",
    ),
    "en": (
        "DejaVuSans-Bold.ttf",
        "LiberationSans-Bold.ttf",
        "NotoSans-Bold.ttf",
        "DejaVuSans.ttf",
    ),
}

_LINUX_FONT_INDEX: dict[str, Path] | None = None


def _build_linux_font_index() -> dict[str, Path]:
    global _LINUX_FONT_INDEX
    if _LINUX_FONT_INDEX is None:
        index: dict[str, Path] = {}
        for root in LINUX_FONT_DIRS:
            if not root.is_dir():
                continue
            for path in root.rglob("*"):
                if path.suffix.lower() in {".ttf", ".ttc", ".otf"} and path.name not in index:
                    index[path.name] = path
        _LINUX_FONT_INDEX = index
    return _LINUX_FONT_INDEX


def resolve_font(script: str, size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    """Resolve a deterministic system font for the target script on Windows or Linux."""
    if sys.platform == "win32" or WINDOWS_FONTS_DIR.is_dir():
        for name in WINDOWS_FONT_CANDIDATES.get(script, ()):
            candidate = WINDOWS_FONTS_DIR / name
            if candidate.is_file():
                return ImageFont.truetype(str(candidate), size=size)

    linux_index = _build_linux_font_index()
    for name in LINUX_FONT_CANDIDATES.get(script, ()):
        candidate = linux_index.get(name)
        if candidate is not None and candidate.is_file():
            return ImageFont.truetype(str(candidate), size=size)

    return ImageFont.load_default(size=size)


def _norm_box(x1: float, y1: float, x2: float, y2: float, w: int, h: int) -> dict[str, float]:
    nx1 = max(0.0, min(1.0, x1 / w))
    ny1 = max(0.0, min(1.0, y1 / h))
    nx2 = max(nx1 + 1e-4, min(1.0, x2 / w))
    ny2 = max(ny1 + 1e-4, min(1.0, y2 / h))
    return {
        "x": round(nx1, 6),
        "y": round(ny1, 6),
        "width": round(nx2 - nx1, 6),
        "height": round(ny2 - ny1, 6),
    }


def _ellipse_safe_area(bx1: int, by1: int, bx2: int, by2: int, pad_x: float = 0.16, pad_y: float = 0.16) -> tuple[int, int, int, int]:
    """Return conservative inscribed safe rectangle inside an ellipse."""
    bw = bx2 - bx1
    bh = by2 - by1
    return (
        int(round(bx1 + bw * pad_x)),
        int(round(by1 + bh * pad_y)),
        int(round(bx2 - bw * pad_x)),
        int(round(by2 - bh * pad_y)),
    )


def _draw_bubble(
    draw: ImageDraw.ImageDraw,
    bbox: tuple[int, int, int, int],
    *,
    tail_points: list[tuple[int, int]] | None = None,
    outline_width: int = 4,
) -> None:
    if tail_points:
        draw.polygon(tail_points, fill=(255, 255, 255), outline=(15, 15, 15), width=outline_width)
    draw.ellipse(bbox, fill=(255, 255, 255), outline=(15, 15, 15), width=outline_width)
    if tail_points:
        # Cover internal ellipse seam where tail meets bubble body
        cx = (bbox[0] + bbox[2]) // 2
        cy = (bbox[1] + bbox[3]) // 2
        inset = outline_width + 2
        draw.ellipse(
            (bbox[0] + inset, bbox[1] + inset, bbox[2] - inset, bbox[3] - inset),
            fill=(255, 255, 255),
        )
        _ = (cx, cy)


def _draw_vertical_ja_columns(
    draw: ImageDraw.ImageDraw,
    columns: list[list[tuple[str, str | None]]],
    right_x: int,
    top_y: int,
    *,
    font_size: int = 34,
    char_step: int = 40,
    col_step: int = 62,
    ruby_size: int = 13,
) -> tuple[int, int, int, int]:
    """Draw vertical Japanese columns right-to-left with optional ruby furigana."""
    main_font = resolve_font("ja", font_size)
    ruby_font = resolve_font("ja", ruby_size)
    min_x, min_y = 10**9, 10**9
    max_x, max_y = 0, 0

    for col_idx, col in enumerate(columns):
        cx = right_x - col_idx * col_step
        for row_idx, (ch, ruby) in enumerate(col):
            cy = top_y + row_idx * char_step
            draw_ch = "｜" if ch == "ー" else ch
            draw.text((cx, cy), draw_ch, font=main_font, fill=(15, 15, 15))
            cb = draw.textbbox((cx, cy), draw_ch, font=main_font)
            min_x = min(min_x, cb[0])
            min_y = min(min_y, cb[1])
            max_x = max(max_x, cb[2])
            max_y = max(max_y, cb[3])
            if ruby:
                rx = cx + font_size + 3
                r_step = max(ruby_size + 1, char_step // max(1, len(ruby)))
                for r_idx, rch in enumerate(ruby):
                    ry = cy + r_idx * min(ruby_size + 2, r_step)
                    draw.text((rx, ry), rch, font=ruby_font, fill=(40, 40, 40))
                    rb = draw.textbbox((rx, ry), rch, font=ruby_font)
                    min_x = min(min_x, rb[0])
                    min_y = min(min_y, rb[1])
                    max_x = max(max_x, rb[2])
                    max_y = max(max_y, rb[3])

    pad = 8
    return min_x - pad, min_y - pad, max_x + pad, max_y + pad


def _draw_centered_lines(
    draw: ImageDraw.ImageDraw,
    script: str,
    lines: list[str],
    center_x: int,
    top_y: int,
    *,
    font_size: int = 32,
    line_step: int = 44,
    fill: tuple[int, int, int] = (15, 15, 15),
) -> tuple[int, int, int, int]:
    font = resolve_font(script, font_size)
    min_x, min_y = 10**9, 10**9
    max_x, max_y = 0, 0
    for idx, line in enumerate(lines):
        lb = draw.textbbox((0, 0), line, font=font)
        lw = lb[2] - lb[0]
        x = center_x - lw // 2
        y = top_y + idx * line_step
        draw.text((x, y), line, font=font, fill=fill)
        tb = draw.textbbox((x, y), line, font=font)
        min_x = min(min_x, tb[0])
        min_y = min(min_y, tb[1])
        max_x = max(max_x, tb[2])
        max_y = max(max_y, tb[3])
    pad = 8
    return min_x - pad, min_y - pad, max_x + pad, max_y + pad


def _build_ja_fixture(images_dir: Path) -> dict[str, Any]:
    w, h = 1000, 1400
    img = Image.new("RGB", (w, h), (250, 250, 248))
    draw = ImageDraw.Draw(img)

    # Right panel (panel-1) and Left panel (panel-2) in RTL manga order
    draw.rectangle((520, 60, 950, 1340), fill=(235, 236, 240), outline=(20, 20, 20), width=4)
    draw.rectangle((50, 60, 480, 1340), fill=(232, 235, 238), outline=(20, 20, 20), width=4)
    # Panel background tones / simple sketch lines outside bubbles
    for y in range(120, 1320, 32):
        draw.line((540, y, 930, y), fill=(218, 220, 226), width=1)
        draw.line((70, y, 460, y), fill=(214, 218, 224), width=1)
    draw.ellipse((620, 760, 880, 1180), fill=(195, 198, 206), outline=(120, 124, 135), width=3)
    draw.polygon([(140, 1260), (260, 920), (390, 1260)], fill=(192, 196, 204), outline=(120, 124, 135), width=3)

    # Bubble 1 (right panel, vertical Japanese with furigana)
    b1 = (575, 130, 895, 580)
    _draw_bubble(draw, b1, tail_points=[(660, 540), (615, 650), (720, 550)])
    t1 = _draw_vertical_ja_columns(
        draw,
        [
            [("今", "きょ"), ("日", "う"), ("の", None), ("作", "さく"), ("戦", "せん")],
            [("を", None), ("話", "はな"), ("そ", None), ("う", None), ("！", None)],
        ],
        right_x=760,
        top_y=210,
        font_size=36,
        char_step=46,
        col_step=80,
        ruby_size=14,
    )
    s1 = _ellipse_safe_area(*b1, pad_x=0.16, pad_y=0.16)

    # Bubble 2 (left panel, narrow vertical enclosed balloon)
    b2 = (145, 150, 315, 660)
    _draw_bubble(draw, b2, tail_points=[(235, 635), (270, 745), (205, 635)])
    t2 = _draw_vertical_ja_columns(
        draw,
        [
            [("時", "じ"), ("間", "かん"), ("が", None), ("無", "な"), ("い", None), ("ぞ", None), ("急", "いそ"), ("げ", None), ("！", None)],
        ],
        right_x=208,
        top_y=205,
        font_size=30,
        char_step=38,
        col_step=52,
        ruby_size=12,
    )
    s2 = _ellipse_safe_area(*b2, pad_x=0.16, pad_y=0.15)

    out_path = images_dir / "ja_page.png"
    img.save(out_path, format="PNG")
    return {
        "sample_id": "JA_PAGE",
        "fixture_id": "JA",
        "reading_direction": "rtl",
        "language": "ja",
        "description": "Two-panel RTL manga page with vertical Japanese, furigana, and a narrow enclosed bubble.",
        "images": [
            {
                "image_id": "ja_page_1",
                "path": "images/ja_page.png",
                "width": w,
                "height": h,
                "is_blank": False,
                "regions": [
                    {
                        "region_id": "ja-r1",
                        "group_id": "ja-g1",
                        "panel_id": "panel-1",
                        "kind": "speech",
                        "script": "ja",
                        "vertical": True,
                        "enclosed": True,
                        "source_text": "今日の作戦を話そう！",
                        "text_box": _norm_box(*t1, w, h),
                        "safe_area": _norm_box(*s1, w, h),
                    },
                    {
                        "region_id": "ja-r2",
                        "group_id": "ja-g2",
                        "panel_id": "panel-2",
                        "kind": "speech",
                        "script": "ja",
                        "vertical": True,
                        "enclosed": True,
                        "source_text": "時間が無いぞ急げ！",
                        "text_box": _norm_box(*t2, w, h),
                        "safe_area": _norm_box(*s2, w, h),
                    },
                ],
            }
        ],
        "groups": [
            {
                "group_id": "ja-g1",
                "order": 1,
                "script": "ja",
                "kind": "speech",
                "enclosed": True,
                "source_text": "今日の作戦を話そう！",
                "expected_english": "Let us discuss today's strategy!",
                "region_ids": ["ja-r1"],
            },
            {
                "group_id": "ja-g2",
                "order": 2,
                "script": "ja",
                "kind": "speech",
                "enclosed": True,
                "source_text": "時間が無いぞ急げ！",
                "expected_english": "We have no time, hurry up before they close the gate!",
                "region_ids": ["ja-r2"],
            },
        ],
    }


def _build_ko_fixture(images_dir: Path) -> dict[str, Any]:
    w, h = 900, 2400
    img = Image.new("RGB", (w, h), (242, 244, 247))
    draw = ImageDraw.Draw(img)

    # Subtle strip panel frames
    draw.rectangle((30, 40, 870, 900), fill=(228, 232, 238), outline=(25, 25, 25), width=4)
    draw.rectangle((30, 960, 870, 2340), fill=(225, 229, 236), outline=(25, 25, 25), width=4)

    # Two neighboring balloons with overlapping Y coordinates (must remain separate)
    b1 = (65, 160, 425, 420)
    _draw_bubble(draw, b1, tail_points=[(220, 410), (260, 500), (290, 410)])
    t1 = _draw_centered_lines(draw, "ko", ["잠깐만", "기다려!"], center_x=245, top_y=235, font_size=34, line_step=46)
    s1 = _ellipse_safe_area(*b1)

    b2 = (465, 210, 840, 480)
    _draw_bubble(draw, b2, tail_points=[(620, 470), (585, 560), (675, 470)])
    t2 = _draw_centered_lines(draw, "ko", ["지금 바로", "가야 해."], center_x=652, top_y=290, font_size=34, line_step=46)
    s2 = _ellipse_safe_area(*b2)

    # Third balloon straddling the 1400 px tile cut (tile1: 0..1400, tile2: 1150..2400)
    b3 = (150, 1210, 750, 1610)
    _draw_bubble(draw, b3, tail_points=[(420, 1595), (455, 1710), (495, 1595)])
    t3 = _draw_centered_lines(
        draw,
        "ko",
        ["여기서 멈출 수 없어", "끝까지 버텨야 해!"],
        center_x=450,
        top_y=1315,
        font_size=36,
        line_step=65,  # second line sits right across y=1380..1430 (crossing y=1400!)
    )
    s3 = _ellipse_safe_area(*b3)

    # Fourth balloon below the tile overlap
    b4 = (210, 1850, 690, 2130)
    _draw_bubble(draw, b4)
    t4 = _draw_centered_lines(draw, "ko", ["문이 열렸어!"], center_x=450, top_y=1960, font_size=36, line_step=48)
    s4 = _ellipse_safe_area(*b4)

    out_path = images_dir / "ko_strip.png"
    img.save(out_path, format="PNG")
    return {
        "sample_id": "KO_STRIP",
        "fixture_id": "KO",
        "reading_direction": "vertical-strip",
        "language": "ko",
        "description": "Korean vertical webtoon strip with two neighboring bubbles and a line crossing the 1400px tile boundary.",
        "images": [
            {
                "image_id": "ko_strip_1",
                "path": "images/ko_strip.png",
                "width": w,
                "height": h,
                "is_blank": False,
                "regions": [
                    {
                        "region_id": "ko-r1",
                        "group_id": "ko-g1",
                        "panel_id": "panel-1",
                        "kind": "speech",
                        "script": "ko",
                        "vertical": False,
                        "enclosed": True,
                        "source_text": "잠깐만 기다려!",
                        "text_box": _norm_box(*t1, w, h),
                        "safe_area": _norm_box(*s1, w, h),
                    },
                    {
                        "region_id": "ko-r2",
                        "group_id": "ko-g2",
                        "panel_id": "panel-1",
                        "kind": "speech",
                        "script": "ko",
                        "vertical": False,
                        "enclosed": True,
                        "source_text": "지금 바로 가야 해.",
                        "text_box": _norm_box(*t2, w, h),
                        "safe_area": _norm_box(*s2, w, h),
                    },
                    {
                        "region_id": "ko-r3",
                        "group_id": "ko-g3",
                        "panel_id": "panel-2",
                        "kind": "speech",
                        "script": "ko",
                        "vertical": False,
                        "enclosed": True,
                        "source_text": "여기서 멈출 수 없어 끝까지 버텨야 해!",
                        "text_box": _norm_box(*t3, w, h),
                        "safe_area": _norm_box(*s3, w, h),
                    },
                    {
                        "region_id": "ko-r4",
                        "group_id": "ko-g4",
                        "panel_id": "panel-2",
                        "kind": "speech",
                        "script": "ko",
                        "vertical": False,
                        "enclosed": True,
                        "source_text": "문이 열렸어!",
                        "text_box": _norm_box(*t4, w, h),
                        "safe_area": _norm_box(*s4, w, h),
                    },
                ],
            }
        ],
        "groups": [
            {
                "group_id": "ko-g1",
                "order": 1,
                "script": "ko",
                "kind": "speech",
                "enclosed": True,
                "source_text": "잠깐만 기다려!",
                "expected_english": "Wait just a moment!",
                "region_ids": ["ko-r1"],
            },
            {
                "group_id": "ko-g2",
                "order": 2,
                "script": "ko",
                "kind": "speech",
                "enclosed": True,
                "source_text": "지금 바로 가야 해.",
                "expected_english": "We have to go right now.",
                "region_ids": ["ko-r2"],
            },
            {
                "group_id": "ko-g3",
                "order": 3,
                "script": "ko",
                "kind": "speech",
                "enclosed": True,
                "source_text": "여기서 멈출 수 없어 끝까지 버텨야 해!",
                "expected_english": "We cannot stop here, we have to hold out until the end!",
                "region_ids": ["ko-r3"],
            },
            {
                "group_id": "ko-g4",
                "order": 4,
                "script": "ko",
                "kind": "speech",
                "enclosed": True,
                "source_text": "문이 열렸어!",
                "expected_english": "The door is open!",
                "region_ids": ["ko-r4"],
            },
        ],
    }


def _build_zh_fixture(images_dir: Path, *, traditional: bool) -> dict[str, Any]:
    w, h = 900, 1200
    img = Image.new("RGB", (w, h), (245, 245, 243))
    draw = ImageDraw.Draw(img)
    draw.rectangle((40, 40, 860, 560), fill=(230, 232, 237), outline=(20, 20, 20), width=4)
    draw.rectangle((40, 610, 860, 1160), fill=(230, 232, 237), outline=(20, 20, 20), width=4)

    if traditional:
        script = "zht"
        fid = "ZHT"
        sid = "ZHT_PAGE"
        fname = "zht_page.png"
        l1 = ["開門！快把這本", "龍書拿過來。"]
        l2 = ["我聽見東邊有", "聲音在學習！"]
        src1 = "開門！快把這本龍書拿過來。"
        src2 = "我聽見東邊有聲音在學習！"
    else:
        script = "zhs"
        fid = "ZHS"
        sid = "ZHS_PAGE"
        fname = "zhs_page.png"
        l1 = ["开门！快把这本", "龙书拿过来。"]
        l2 = ["我听见东边有", "声音在学习！"]
        src1 = "开门！快把这本龙书拿过来。"
        src2 = "我听见东边有声音在学习！"

    b1 = (140, 110, 760, 430)
    _draw_bubble(draw, b1, tail_points=[(410, 420), (440, 515), (485, 420)])
    t1 = _draw_centered_lines(draw, script, l1, center_x=450, top_y=210, font_size=38, line_step=56)
    s1 = _ellipse_safe_area(*b1)

    b2 = (160, 680, 740, 1000)
    _draw_bubble(draw, b2, tail_points=[(410, 990), (440, 1085), (485, 990)])
    t2 = _draw_centered_lines(draw, script, l2, center_x=450, top_y=780, font_size=38, line_step=56)
    s2 = _ellipse_safe_area(*b2)

    out_path = images_dir / fname
    img.save(out_path, format="PNG")
    prefix = script
    return {
        "sample_id": sid,
        "fixture_id": fid,
        "reading_direction": "ltr",
        "language": script,
        "description": f"{fid} page with distinct script-specific characters and enclosed speech bubbles.",
        "images": [
            {
                "image_id": f"{prefix}_page_1",
                "path": f"images/{fname}",
                "width": w,
                "height": h,
                "is_blank": False,
                "regions": [
                    {
                        "region_id": f"{prefix}-r1",
                        "group_id": f"{prefix}-g1",
                        "panel_id": "panel-1",
                        "kind": "speech",
                        "script": script,
                        "vertical": False,
                        "enclosed": True,
                        "source_text": src1,
                        "text_box": _norm_box(*t1, w, h),
                        "safe_area": _norm_box(*s1, w, h),
                    },
                    {
                        "region_id": f"{prefix}-r2",
                        "group_id": f"{prefix}-g2",
                        "panel_id": "panel-2",
                        "kind": "speech",
                        "script": script,
                        "vertical": False,
                        "enclosed": True,
                        "source_text": src2,
                        "text_box": _norm_box(*t2, w, h),
                        "safe_area": _norm_box(*s2, w, h),
                    },
                ],
            }
        ],
        "groups": [
            {
                "group_id": f"{prefix}-g1",
                "order": 1,
                "script": script,
                "kind": "speech",
                "enclosed": True,
                "source_text": src1,
                "expected_english": "Open the door! Hurry and bring that dragon book here.",
                "region_ids": [f"{prefix}-r1"],
            },
            {
                "group_id": f"{prefix}-g2",
                "order": 2,
                "script": script,
                "kind": "speech",
                "enclosed": True,
                "source_text": src2,
                "expected_english": "I hear sounds of studying over in the east!",
                "region_ids": [f"{prefix}-r2"],
            },
        ],
    }


def _build_seam_fixtures(images_dir: Path) -> list[dict[str, Any]]:
    # Positive pair: continuous bubble sliced at boundary across unequal image dimensions (800x600 and 960x640)
    cw, ch = 800, 1133
    canvas = Image.new("RGB", (cw, ch), (228, 232, 238))
    cdraw = ImageDraw.Draw(canvas)
    cdraw.rectangle((30, 30, 770, 1100), fill=(216, 222, 230), outline=(25, 25, 25), width=4)

    # Single large enclosed bubble straddling y=600 split line!
    bubble_box = (140, 420, 660, 780)
    _draw_bubble(cdraw, bubble_box, tail_points=[(370, 770), (400, 885), (440, 770)])
    # Line 1 completely above y=600, Line 2 straddling y=600 (from ~582 to ~622)
    t_full = _draw_centered_lines(
        cdraw,
        "ko",
        ["오늘 밤에", "출발한다!"],
        center_x=400,
        top_y=515,
        font_size=36,
        line_step=62,
    )
    s_full = _ellipse_safe_area(*bubble_box)

    top_img = canvas.crop((0, 0, 800, 600))
    bot_raw = canvas.crop((0, 600, 800, 1133))
    # Resize bottom file to 960x640 -> fractional scale (1.2x horizontal, 640/533 vertical)
    bot_w, bot_h = 960, 640
    scale_x = bot_w / 800.0
    scale_y = bot_h / 533.0
    bot_img = bot_raw.resize((bot_w, bot_h), Image.Resampling.LANCZOS)

    top_img.save(images_dir / "seam_pos_top.png", format="PNG")
    bot_img.save(images_dir / "seam_pos_bot.png", format="PNG")

    top_t = (t_full[0], t_full[1], t_full[2], 600)
    top_s = (s_full[0], s_full[1], s_full[2], 600)
    bot_t = (
        int(round(t_full[0] * scale_x)),
        0,
        int(round(t_full[2] * scale_x)),
        int(round((t_full[3] - 600) * scale_y)),
    )
    bot_s = (
        int(round(s_full[0] * scale_x)),
        0,
        int(round(s_full[2] * scale_x)),
        int(round((s_full[3] - 600) * scale_y)),
    )

    pos_sample = {
        "sample_id": "SEAM_POSITIVE",
        "fixture_id": "SEAM",
        "seam_type": "positive",
        "reading_direction": "vertical-strip",
        "language": "ko",
        "description": "One speech balloon split across two unequal-width images (800x600 and 960x640).",
        "images": [
            {
                "image_id": "seam_pos_top",
                "path": "images/seam_pos_top.png",
                "width": 800,
                "height": 600,
                "is_blank": False,
                "seam_role": "top",
                "regions": [
                    {
                        "region_id": "seam-pos-top-r1",
                        "group_id": "seam-pos-g1",
                        "panel_id": "panel-1",
                        "kind": "speech",
                        "script": "ko",
                        "vertical": False,
                        "enclosed": True,
                        "source_text": "오늘 밤에 출발한다!",
                        "text_box": _norm_box(*top_t, 800, 600),
                        "safe_area": _norm_box(*top_s, 800, 600),
                    }
                ],
            },
            {
                "image_id": "seam_pos_bot",
                "path": "images/seam_pos_bot.png",
                "width": bot_w,
                "height": bot_h,
                "is_blank": False,
                "seam_role": "bottom",
                "regions": [
                    {
                        "region_id": "seam-pos-bot-r1",
                        "group_id": "seam-pos-g1",
                        "panel_id": "panel-1",
                        "kind": "speech",
                        "script": "ko",
                        "vertical": False,
                        "enclosed": True,
                        "source_text": "오늘 밤에 출발한다!",
                        "text_box": _norm_box(*bot_t, bot_w, bot_h),
                        "safe_area": _norm_box(*bot_s, bot_w, bot_h),
                    }
                ],
            },
        ],
        "groups": [
            {
                "group_id": "seam-pos-g1",
                "order": 1,
                "script": "ko",
                "kind": "speech",
                "enclosed": True,
                "source_text": "오늘 밤에 출발한다!",
                "expected_english": "We head out tonight!",
                "region_ids": ["seam-pos-top-r1", "seam-pos-bot-r1"],
            }
        ],
    }

    # Negative pair: two adjacent but distinctly closed bubbles separated across files
    nw, nh = 800, 600
    neg_top = Image.new("RGB", (nw, nh), (230, 234, 240))
    nt_draw = ImageDraw.Draw(neg_top)
    nt_draw.rectangle((30, 30, 770, 580), fill=(220, 224, 232), outline=(25, 25, 25), width=4)
    nb1 = (170, 340, 630, 550)
    _draw_bubble(nt_draw, nb1)
    nt1 = _draw_centered_lines(nt_draw, "ko", ["첫 번째 대화"], center_x=400, top_y=425, font_size=34)
    ns1 = _ellipse_safe_area(*nb1)
    neg_top.save(images_dir / "seam_neg_top.png", format="PNG")

    neg_bot = Image.new("RGB", (nw, nh), (230, 234, 240))
    nb_draw = ImageDraw.Draw(neg_bot)
    nb_draw.rectangle((30, 20, 770, 570), fill=(220, 224, 232), outline=(25, 25, 25), width=4)
    nb2 = (170, 50, 630, 260)
    _draw_bubble(nb_draw, nb2)
    nt2 = _draw_centered_lines(nb_draw, "ko", ["두 번째 대화"], center_x=400, top_y=135, font_size=34)
    ns2 = _ellipse_safe_area(*nb2)
    neg_bot.save(images_dir / "seam_neg_bot.png", format="PNG")

    neg_sample = {
        "sample_id": "SEAM_NEGATIVE",
        "fixture_id": "SEAM",
        "seam_type": "negative",
        "reading_direction": "vertical-strip",
        "language": "ko",
        "description": "Two separate adjacent enclosed bubbles across two files that must remain distinct.",
        "images": [
            {
                "image_id": "seam_neg_top",
                "path": "images/seam_neg_top.png",
                "width": nw,
                "height": nh,
                "is_blank": False,
                "seam_role": "top",
                "regions": [
                    {
                        "region_id": "seam-neg-r1",
                        "group_id": "seam-neg-g1",
                        "panel_id": "panel-1",
                        "kind": "speech",
                        "script": "ko",
                        "vertical": False,
                        "enclosed": True,
                        "source_text": "첫 번째 대화",
                        "text_box": _norm_box(*nt1, nw, nh),
                        "safe_area": _norm_box(*ns1, nw, nh),
                    }
                ],
            },
            {
                "image_id": "seam_neg_bot",
                "path": "images/seam_neg_bot.png",
                "width": nw,
                "height": nh,
                "is_blank": False,
                "seam_role": "bottom",
                "regions": [
                    {
                        "region_id": "seam-neg-r2",
                        "group_id": "seam-neg-g2",
                        "panel_id": "panel-2",
                        "kind": "speech",
                        "script": "ko",
                        "vertical": False,
                        "enclosed": True,
                        "source_text": "두 번째 대화",
                        "text_box": _norm_box(*nt2, nw, nh),
                        "safe_area": _norm_box(*ns2, nw, nh),
                    }
                ],
            },
        ],
        "groups": [
            {
                "group_id": "seam-neg-g1",
                "order": 1,
                "script": "ko",
                "kind": "speech",
                "enclosed": True,
                "source_text": "첫 번째 대화",
                "expected_english": "First line of dialogue",
                "region_ids": ["seam-neg-r1"],
            },
            {
                "group_id": "seam-neg-g2",
                "order": 2,
                "script": "ko",
                "kind": "speech",
                "enclosed": True,
                "source_text": "두 번째 대화",
                "expected_english": "Second line of dialogue",
                "region_ids": ["seam-neg-r2"],
            },
        ],
    }

    return [pos_sample, neg_sample]


def _build_art_fixtures(images_dir: Path) -> list[dict[str, Any]]:
    w, h = 900, 1100
    # Smooth twilight gradient background + crisp geometric moon & mountain illustration
    y_grad = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None]
    x_grad = np.linspace(0.0, 1.0, w, dtype=np.float32)[None, :]
    r = np.clip(45 + 165 * y_grad + 25 * x_grad, 0, 255).astype(np.uint8)
    g = np.clip(55 + 85 * y_grad + 20 * (1.0 - x_grad), 0, 255).astype(np.uint8)
    b = np.clip(125 + 45 * (1.0 - y_grad) + 30 * x_grad, 0, 255).astype(np.uint8)
    arr = np.stack([np.broadcast_to(r, (h, w)), np.broadcast_to(g, (h, w)), np.broadcast_to(b, (h, w))], axis=-1)
    art_img = Image.fromarray(arr, mode="RGB")
    draw = ImageDraw.Draw(art_img)

    # Geometric scene artwork (must NOT be erased by solid fills!)
    draw.ellipse((580, 120, 760, 300), fill=(250, 232, 175), outline=(255, 245, 205), width=3)
    draw.polygon([(0, 1100), (260, 620), (520, 1100)], fill=(38, 42, 72))
    draw.polygon([(350, 1100), (660, 560), (900, 1100)], fill=(28, 32, 58))

    # Unboxed narration directly over the sky gradient
    nar_font = resolve_font("ja", 36)
    nar_text = "夜が明ける"
    nx, ny = 95, 130
    draw.text((nx + 2, ny + 2), nar_text, font=nar_font, fill=(10, 12, 22))
    draw.text((nx, ny), nar_text, font=nar_font, fill=(252, 252, 250))
    nb = draw.textbbox((nx, ny), nar_text, font=nar_font)
    nar_box = (nb[0] - 8, nb[1] - 8, nb[2] + 8, nb[3] + 8)

    # Stylized unboxed sound effect over mountain/sky gradient
    sfx_font = resolve_font("ja", 54)
    sfx_text = "ドゴォッ"
    sx, sy = 360, 510
    draw.text((sx + 3, sy + 3), sfx_text, font=sfx_font, fill=(15, 10, 20))
    draw.text((sx, sy), sfx_text, font=sfx_font, fill=(255, 220, 95))
    sb = draw.textbbox((sx, sy), sfx_text, font=sfx_font)
    sfx_box = (sb[0] - 8, sb[1] - 8, sb[2] + 8, sb[3] + 8)

    art_img.save(images_dir / "art_scene.png", format="PNG")

    scene_sample = {
        "sample_id": "ART_SCENE",
        "fixture_id": "ART",
        "reading_direction": "rtl",
        "language": "ja",
        "description": "Gradient artwork with unboxed narration and sound effect; artwork must not be erased.",
        "images": [
            {
                "image_id": "art_scene_1",
                "path": "images/art_scene.png",
                "width": w,
                "height": h,
                "is_blank": False,
                "regions": [
                    {
                        "region_id": "art-r1",
                        "group_id": "art-g1",
                        "panel_id": "panel-1",
                        "kind": "narration",
                        "script": "ja",
                        "vertical": False,
                        "enclosed": False,
                        "source_text": nar_text,
                        "text_box": _norm_box(*nar_box, w, h),
                        "safe_area": None,
                    },
                    {
                        "region_id": "art-r2",
                        "group_id": "art-g2",
                        "panel_id": "panel-1",
                        "kind": "sfx",
                        "script": "ja",
                        "vertical": False,
                        "enclosed": False,
                        "source_text": sfx_text,
                        "text_box": _norm_box(*sfx_box, w, h),
                        "safe_area": None,
                    },
                ],
            }
        ],
        "groups": [
            {
                "group_id": "art-g1",
                "order": 1,
                "script": "ja",
                "kind": "narration",
                "enclosed": False,
                "source_text": nar_text,
                "expected_english": "Dawn begins to break.",
                "region_ids": ["art-r1"],
            },
            {
                "group_id": "art-g2",
                "order": 2,
                "script": "ja",
                "kind": "sfx",
                "enclosed": False,
                "source_text": sfx_text,
                "expected_english": "RUMBLE!",
                "region_ids": ["art-r2"],
            },
        ],
    }

    # Blank page
    bw, bh = 800, 1000
    blank_img = Image.new("RGB", (bw, bh), (255, 255, 255))
    blank_img.save(images_dir / "art_blank.png", format="PNG")
    blank_sample = {
        "sample_id": "ART_BLANK",
        "fixture_id": "ART",
        "reading_direction": "rtl",
        "language": "unknown",
        "description": "Blank page with no dialogue or regions; must remain pixel-identical.",
        "images": [
            {
                "image_id": "art_blank_1",
                "path": "images/art_blank.png",
                "width": bw,
                "height": bh,
                "is_blank": True,
                "regions": [],
            }
        ],
        "groups": [],
    }
    return [scene_sample, blank_sample]


def generate_all_fixtures(fixtures_dir: Path | None = None) -> Path:
    """Generate all deterministic synthetic Phase 0 fixtures and validate manifest.json."""
    target_dir = fixtures_dir or (Path(__file__).resolve().parent)
    images_dir = target_dir / "images"
    images_dir.mkdir(parents=True, exist_ok=True)

    samples: list[dict[str, Any]] = [
        _build_ja_fixture(images_dir),
        _build_ko_fixture(images_dir),
        _build_zh_fixture(images_dir, traditional=False),
        _build_zh_fixture(images_dir, traditional=True),
        *_build_seam_fixtures(images_dir),
        *_build_art_fixtures(images_dir),
    ]
    manifest = {"version": 1, "samples": samples}
    manifest_path = target_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    load_manifest(manifest_path, require_all_fixture_ids=True, verify_files_exist=True)
    return manifest_path


if __name__ == "__main__":
    out = generate_all_fixtures()
    print(f"Generated and validated fixtures at {out}")
