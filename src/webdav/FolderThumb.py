"""目录缩略图策略：从目录内容中挑选有代表性的预览并拼成缩略图。

优先级：直接图片/已缓存视频 -> 已缓存子目录缩略图 -> 有界叶子内容扫描 -> 音乐封面/卡片
-> 代码高亮 -> 文件类型卡片。目录预览不会主动启动 ffmpeg，也不递归生成中间层目录缓存。
所有扫描都受共享预算限制，不跟随符号链接/目录联接，避免大目录或循环目录拖慢服务。
"""

from __future__ import annotations

import base64
import hashlib
import io
import os
import random
import textwrap
from dataclasses import dataclass, field
from typing import Callable, List, Optional, Tuple

from PIL import Image, ImageDraw, ImageFont

FOLDER_THUMB_VERSION = "folder-v4"

MAX_TILES = 4
MAX_LEAF_SCAN_DEPTH = 2
MAX_SCAN_ENTRIES = 300
MAX_CHILD_DIRS = 6
MAX_IMAGE_ATTEMPTS = 8
MAX_VIDEO_ATTEMPTS = 4
MAX_AUDIO_ATTEMPTS = 3
MAX_CODE_BYTES = 32 * 1024
MAX_CODE_LINES = 90
MAX_COVER_BYTES = 20 * 1024 * 1024

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".gif", ".bmp", ".webp"}
VIDEO_EXTS = {".mp4", ".avi", ".mov", ".mkv", ".flv", ".wmv"}
AUDIO_EXTS = {".mp3", ".flac", ".wav", ".m4a", ".aac", ".ogg", ".opus", ".wma", ".ape", ".alac"}
MEDIA_EXTS = IMAGE_EXTS | VIDEO_EXTS

CODE_EXTS = {
    ".py", ".pyw", ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".vue", ".svelte",
    ".java", ".kt", ".kts", ".go", ".rs", ".c", ".cc", ".cpp", ".cxx", ".h", ".hpp",
    ".cs", ".php", ".rb", ".swift", ".m", ".mm", ".dart", ".lua", ".r", ".scala",
    ".sh", ".bash", ".zsh", ".ps1", ".bat", ".cmd", ".sql", ".html", ".htm", ".css",
    ".scss", ".less", ".xml", ".json", ".yaml", ".yml", ".toml", ".ini", ".cfg",
    ".conf", ".md", ".rst", ".tex", ".gradle", ".cmake", ".proto", ".graphql",
}
CODE_NAMES = {
    "dockerfile", "makefile", "jenkinsfile", "vagrantfile", "procfile", "gemfile",
    "rakefile", "brewfile", "cmakelists.txt",
}
SOURCE_EXT_SCORE = {
    ".py": 0, ".js": 0, ".jsx": 0, ".mjs": 0, ".cjs": 0, ".ts": 0, ".tsx": 0,
    ".vue": 0, ".svelte": 0, ".java": 0, ".kt": 0, ".go": 0, ".rs": 0, ".c": 0,
    ".cc": 0, ".cpp": 0, ".h": 0, ".hpp": 0, ".cs": 0, ".php": 0, ".rb": 0,
    ".swift": 0, ".dart": 0, ".lua": 0, ".sh": 0, ".bash": 0, ".ps1": 0,
    ".sql": 0, ".html": 1, ".htm": 1, ".css": 1, ".scss": 1, ".less": 1,
    ".md": 1, ".rst": 1, ".xml": 1, ".json": 2, ".yaml": 2, ".yml": 2,
    ".toml": 2, ".ini": 2, ".cfg": 2, ".conf": 2,
}

IGNORED_DIRS = {
    ".git", ".svn", ".hg", "node_modules", "__pycache__", ".venv", "venv",
    ".cache", "cache", "caches", ".thumbnails", "thumbnails", "@eadir",
    "$recycle.bin", "system volume information", "lost+found",
}
SYSTEM_FILE_NAMES = {
    "thumbs.db", "desktop.ini", ".ds_store", ".localized", "ehthumbs.db",
}
LOCK_FILE_NAMES = {
    "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "poetry.lock", "pipfile.lock",
    "cargo.lock", "composer.lock", "gemfile.lock", "uv.lock", "bun.lockb",
}

IMAGE_BG = (240, 240, 240)
DARK_BG = (13, 17, 23)
DARK_PANEL = (22, 27, 34)


@dataclass
class FileInfo:
    name: str
    path: str
    ext: str
    size: int


@dataclass
class DirectorySnapshot:
    files: List[FileInfo] = field(default_factory=list)
    subdirs: List[str] = field(default_factory=list)


@dataclass
class ScanBudget:
    """一次请求内所有递归目录共享的扫描预算。"""

    max_entries: int = MAX_SCAN_ENTRIES
    max_dirs: int = MAX_CHILD_DIRS
    entries: int = 0
    dirs: int = 0

    def take_entry(self) -> bool:
        if self.entries >= self.max_entries:
            return False
        self.entries += 1
        return True

    def take_dir(self) -> bool:
        if self.dirs >= self.max_dirs:
            return False
        self.dirs += 1
        return True


def _is_hidden_or_junk(name: str) -> bool:
    lower = name.lower()
    return (
        name.startswith(".")
        or name.startswith("~$")
        or lower in SYSTEM_FILE_NAMES
    )


def _is_junction(path: str) -> bool:
    isjunction = getattr(os.path, "isjunction", None)
    if isjunction is None:
        return False
    try:
        return bool(isjunction(path))
    except OSError:
        return False


def scan_directory(path: str, budget: ScanBudget) -> DirectorySnapshot:
    snapshot = DirectorySnapshot()
    try:
        with os.scandir(path) as iterator:
            entries = sorted(iterator, key=lambda item: item.name.lower())
    except OSError:
        return snapshot

    for entry in entries:
        if not budget.take_entry():
            break
        name = entry.name
        if _is_hidden_or_junk(name):
            continue
        try:
            if entry.is_symlink() or _is_junction(entry.path):
                continue
            if entry.is_dir(follow_symlinks=False):
                if name.lower() in IGNORED_DIRS:
                    continue
                snapshot.subdirs.append(entry.path)
            elif entry.is_file(follow_symlinks=False):
                ext = os.path.splitext(name)[1].lower()
                try:
                    size = entry.stat(follow_symlinks=False).st_size
                except OSError:
                    size = 0
                snapshot.files.append(FileInfo(name=name, path=entry.path, ext=ext, size=size))
        except OSError:
            continue
    return snapshot


def _spread(items: List, limit: int) -> List:
    """在有序列表中均匀抽取最多 limit 个元素，结果稳定、不含随机。"""
    if limit <= 0:
        return []
    if len(items) <= limit:
        return list(items)
    if limit == 1:
        return [items[0]]
    last = len(items) - 1
    return [items[round(i * last / (limit - 1))] for i in range(limit)]


def _flatten_rgb(img: Image.Image) -> Image.Image:
    if img.mode in ("RGBA", "LA") or "transparency" in img.info:
        rgba = img.convert("RGBA")
        background = Image.new("RGBA", rgba.size, (24, 24, 27, 255))
        return Image.alpha_composite(background, rgba).convert("RGB")
    return img.convert("RGB")


def _open_image_bytes(data) -> Image.Image:
    with Image.open(data) as opened:
        opened.load()
        return _flatten_rgb(opened)


def _cover_crop(img: Image.Image, target_width: int, target_height: int) -> Image.Image:
    target_width = max(1, target_width)
    target_height = max(1, target_height)
    img_width, img_height = img.size
    if img_width <= 0 or img_height <= 0:
        return Image.new("RGB", (target_width, target_height), IMAGE_BG)
    scale = max(target_width / img_width, target_height / img_height)
    new_width = max(target_width, int(round(img_width * scale)))
    new_height = max(target_height, int(round(img_height * scale)))
    resized = img.resize((new_width, new_height), Image.LANCZOS)
    left = max(0, (new_width - target_width) // 2)
    top = max(0, (new_height - target_height) // 2)
    return resized.crop((left, top, left + target_width, top + target_height))


def _tile_rects(count: int, size: int) -> List[Tuple[int, int, int, int]]:
    half = size // 2
    rest = size - half
    if count <= 1:
        return [(0, 0, size, size)]
    if count == 2:
        return [(0, 0, half, size), (half, 0, rest, size)]
    if count == 3:
        return [(0, 0, size, half), (0, half, half, rest), (half, half, rest, rest)]
    return [
        (0, 0, half, half),
        (half, 0, rest, half),
        (0, half, half, rest),
        (half, half, rest, rest),
    ]


def compose_tiles(images: List[Image.Image], size: int) -> Image.Image:
    images = images[:MAX_TILES]
    canvas = Image.new("RGB", (size, size), IMAGE_BG)
    for img, (x, y, width, height) in zip(images, _tile_rects(len(images), size)):
        canvas.paste(_cover_crop(img, width, height), (x, y))
    return canvas


def _media_candidates(files: List[FileInfo]) -> Tuple[List[FileInfo], List[FileInfo]]:
    images = []
    videos = []
    for item in files:
        if item.size <= 0:
            continue
        if item.ext in IMAGE_EXTS:
            images.append(item)
        elif item.ext in VIDEO_EXTS:
            videos.append(item)
    return images, videos


def _candidate_thumb_sizes(size: int) -> List[int]:
    sizes = []
    for value in (size, 256, 128, 512, 64):
        try:
            value = max(32, min(1024, int(value)))
        except (TypeError, ValueError):
            continue
        if value not in sizes:
            sizes.append(value)
    return sizes


def _load_cached_media_thumb(item: FileInfo, size: int) -> Optional[Image.Image]:
    """只读取已经缓存好的图片/视频文件缩略图，不触发新的解码或 ffmpeg。"""
    try:
        from src.webdav import Thumb
    except Exception:
        return None
    for candidate_size in _candidate_thumb_sizes(size):
        try:
            data = Thumb.get_cache(item.path, candidate_size)
        except Exception:
            data = None
        if not data:
            continue
        try:
            return _open_image_bytes(data)
        except Exception:
            continue
    return None


def _load_media_thumb(item: FileInfo, size: int) -> Optional[Image.Image]:
    cached = _load_cached_media_thumb(item, size)
    if cached is not None:
        return cached
    # 图片可以按需生成；视频只复用已有缩略图，避免目录预览批量启动 ffmpeg。
    if item.ext not in IMAGE_EXTS:
        return None
    try:
        from src.webdav import Thumb

        data = Thumb.getImageThumb(item.path, size)
        return _open_image_bytes(data)
    except Exception:
        return None


def _build_direct_media(
    files: List[FileInfo],
    size: int,
    deferred: Optional[List[str]] = None,
) -> Optional[Image.Image]:
    images, videos = _media_candidates(files)
    if not images and not videos:
        return None

    results: List[Image.Image] = []
    seen = set()
    uncached_video = False

    def try_candidates(candidates: List[FileInfo], limit: int, videos_only: bool = False):
        nonlocal uncached_video
        for item in _spread(candidates, limit):
            if len(results) >= MAX_TILES:
                return
            if item.path in seen:
                continue
            seen.add(item.path)
            image = _load_media_thumb(item, size)
            if image is not None:
                results.append(image)
            elif videos_only or item.ext in VIDEO_EXTS:
                uncached_video = True

    try_candidates(images, MAX_IMAGE_ATTEMPTS)
    if videos:
        try_candidates(videos, MAX_VIDEO_ATTEMPTS, videos_only=True)

    if uncached_video and deferred is not None:
        deferred.append("video")

    if not results:
        return None
    return compose_tiles(results, size)


def _pick_audio_files(files: List[FileInfo]) -> List[FileInfo]:
    return [item for item in files if item.ext in AUDIO_EXTS and item.size > 0]


def _tag_value(tags, keys):
    for key in keys:
        try:
            value = tags.get(key)
        except Exception:
            continue
        if isinstance(value, (list, tuple)):
            value = value[0] if value else None
        if hasattr(value, "text"):
            text = value.text
            value = text[0] if isinstance(text, (list, tuple)) and text else text
        if value:
            try:
                text = str(value).strip()
            except Exception:
                continue
            if text:
                return text
    return None


def _read_audio_cover_and_tags(path: str):
    """返回 (封面字节, 标题, 艺术家)，读取失败时尽量返回已拿到的部分。"""
    cover = None
    title = None
    artist = None
    try:
        import mutagen
    except ImportError:
        return cover, title, artist

    try:
        audio = mutagen.File(path)
    except Exception:
        audio = None

    if audio is not None:
        tags = getattr(audio, "tags", None)
        pictures = getattr(audio, "pictures", None)
        if pictures:
            try:
                cover = pictures[0].data
            except Exception:
                cover = None
        if cover is None and tags is not None:
            try:
                if hasattr(tags, "getall"):
                    apics = tags.getall("APIC")
                    if apics:
                        cover = apics[0].data
            except Exception:
                pass
            if cover is None and hasattr(tags, "get"):
                try:
                    covr = tags.get("covr")
                    if covr:
                        cover = bytes(covr[0])
                except Exception:
                    pass
            if cover is None and hasattr(tags, "get"):
                try:
                    raw = tags.get("metadata_block_picture")
                    if raw:
                        value = raw[0] if isinstance(raw, (list, tuple)) else raw
                        if isinstance(value, bytes):
                            raw_picture = value
                        else:
                            raw_picture = base64.b64decode(value)
                        from mutagen.flac import Picture

                        cover = Picture(raw_picture).data
                except Exception:
                    pass
        if tags is not None:
            title = _tag_value(tags, ("TIT2", "title"))
            artist = _tag_value(tags, ("TPE1", "artist"))

    try:
        easy = mutagen.File(path, easy=True)
        easy_tags = getattr(easy, "tags", None) if easy is not None else None
        if easy_tags:
            title = title or _tag_value(easy_tags, ("title",))
            artist = artist or _tag_value(easy_tags, ("artist",))
    except Exception:
        pass

    return cover, title, artist


def _mix_color(a, b, amount: float):
    amount = max(0.0, min(1.0, amount))
    return tuple(int(round(a[i] * (1 - amount) + b[i] * amount)) for i in range(3))


def _vertical_gradient(size: int, top, bottom) -> Image.Image:
    strip = Image.new("RGB", (1, size))
    pixels = strip.load()
    for y in range(size):
        t = y / max(1, size - 1)
        pixels[0, y] = _mix_color(top, bottom, t)
    return strip.resize((size, size), Image.BILINEAR)


_FONT_CACHE = {}


def _font(size: int, kind: str = "ui", bold: bool = False):
    size = max(6, int(round(size)))
    key = (size, kind, bold)
    cached = _FONT_CACHE.get(key)
    if cached is not None:
        return cached

    windir = os.environ.get("WINDIR", r"C:\Windows")
    font_dir = os.path.join(windir, "Fonts")
    if kind == "mono":
        names = ["consolab.ttf", "consola.ttf"] if bold else ["consola.ttf", "consolab.ttf"]
        names += ["CascadiaMono.ttf", "DejaVuSansMono.ttf"]
        extra = [
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
            "/usr/share/fonts/dejavu/DejaVuSansMono.ttf",
        ]
    else:
        if bold:
            names = ["msyhbd.ttc", "simhei.ttf", "segoeuib.ttf", "arialbd.ttf", "DejaVuSans-Bold.ttf"]
        else:
            names = ["msyh.ttc", "simhei.ttf", "segoeui.ttf", "arial.ttf", "DejaVuSans.ttf"]
        extra = [
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        ]
    candidates = [os.path.join(font_dir, name) for name in names] + extra
    font = None
    for path in candidates:
        if not os.path.exists(path):
            continue
        try:
            font = ImageFont.truetype(path, size)
            break
        except Exception:
            continue
    if font is None:
        try:
            font = ImageFont.load_default(size=size)
        except Exception:
            font = ImageFont.load_default()
    _FONT_CACHE[key] = font
    return font


def _fit_text(draw: ImageDraw.ImageDraw, text: str, font, max_width: int) -> str:
    if max_width <= 0:
        return ""
    if draw.textlength(text, font=font) <= max_width:
        return text
    ellipsis = "…"
    low, high = 0, len(text)
    while low < high:
        mid = (low + high + 1) // 2
        if draw.textlength(text[:mid] + ellipsis, font=font) <= max_width:
            low = mid
        else:
            high = mid - 1
    return text[:low] + ellipsis


def _wrap_text(draw, text: str, font, max_width: int, max_lines: int = 2) -> List[str]:
    lines: List[str] = []
    remaining = text
    for index in range(max_lines):
        if not remaining:
            break
        if draw.textlength(remaining, font=font) <= max_width:
            lines.append(remaining)
            remaining = ""
            break
        low, high = 1, len(remaining)
        best = 1
        while low <= high:
            mid = (low + high) // 2
            if draw.textlength(remaining[:mid], font=font) <= max_width:
                best = mid
                low = mid + 1
            else:
                high = mid - 1
        chunk = remaining[:best]
        remaining = remaining[best:]
        if index == max_lines - 1 and remaining:
            chunk = _fit_text(draw, chunk + remaining, font, max_width)
            remaining = ""
        lines.append(chunk)
    return lines


def _decode_cover(data, size: int) -> Optional[Image.Image]:
    if not data or len(data) > MAX_COVER_BYTES:
        return None
    try:
        image = _open_image_bytes(io.BytesIO(data))
        return _cover_crop(image, size, size)
    except Exception:
        return None


def _render_music_card(size: int, folder_name: str, title: str, artist: str, track_count: int) -> Image.Image:
    palette = [
        (56, 189, 248),
        (167, 139, 250),
        (52, 211, 153),
        (251, 146, 60),
        (244, 114, 182),
    ]
    seed = hashlib.md5(folder_name.encode("utf-8", "ignore")).digest()
    accent = palette[seed[0] % len(palette)]
    top = _mix_color(accent, (10, 12, 18), 0.78)
    bottom = (10, 12, 18)
    canvas = _vertical_gradient(size, top, bottom)
    draw = ImageDraw.Draw(canvas)

    cx = size * 0.5
    cy = size * 0.36
    radius = size * 0.19
    disc = _mix_color(accent, (16, 18, 24), 0.45)
    draw.ellipse((cx - radius, cy - radius, cx + radius, cy + radius), fill=disc)
    inner = _mix_color(accent, (16, 18, 24), 0.65)
    ring_w = max(1, int(size * 0.012))
    for ratio in (0.72, 0.48):
        r = radius * ratio
        draw.ellipse((cx - r, cy - r, cx + r, cy + r), outline=inner, width=ring_w)
    hole = max(2, int(radius * 0.20))
    draw.ellipse((cx - hole, cy - hole, cx + hole, cy + hole), fill=_mix_color(accent, (255, 255, 255), 0.35))

    # 波形条
    rng = random.Random(int.from_bytes(seed[:8], "big"))
    bar_count = 25
    bar_space = size * 0.032
    band_left = size * 0.5 - bar_space * (bar_count - 1) / 2
    bar_width = max(1, int(size * 0.013))
    band_center = size * 0.70
    max_half = size * 0.065
    bar_color = _mix_color(accent, (255, 255, 255), 0.12)
    for i in range(bar_count):
        factor = 0.25 + rng.random() * 0.75
        half = max(1, int(max_half * factor))
        x = band_left + i * bar_space
        draw.rounded_rectangle(
            (x - bar_width / 2, band_center - half, x + bar_width / 2, band_center + half),
            radius=bar_width / 2,
            fill=bar_color,
        )

    title_font = _font(max(8, size * 0.050), "ui", bold=True)
    sub_font = _font(max(6, size * 0.032), "ui", bold=False)
    title_text = _fit_text(draw, title or folder_name, title_font, int(size * 0.84))
    draw.text((size * 0.5, size * 0.81), title_text, font=title_font, fill=(238, 242, 248), anchor="mm")
    subtitle = artist or f"{max(1, track_count)} 首曲目"
    if artist and track_count > 0:
        subtitle = f"{artist} · {track_count} 首曲目"
    subtitle_text = _fit_text(draw, subtitle, sub_font, int(size * 0.84))
    draw.text((size * 0.5, size * 0.90), subtitle_text, font=sub_font, fill=(160, 172, 188), anchor="mm")
    if size >= 192:
        label_font = _font(max(7, size * 0.026), "mono", bold=True)
        draw.text((size * 0.07, size * 0.07), "AUDIO", font=label_font, fill=accent)
    return canvas


def _build_music_preview(full_path: str, audio_files: List[FileInfo], size: int) -> Image.Image:
    cover = None
    title = None
    artist = None
    for item in audio_files[:MAX_AUDIO_ATTEMPTS]:
        file_cover, file_title, file_artist = _read_audio_cover_and_tags(item.path)
        title = title or file_title or os.path.splitext(item.name)[0]
        artist = artist or file_artist
        if file_cover is None:
            continue
        cover = _decode_cover(file_cover, size)
        if cover is not None:
            return cover
    if title is None:
        title = os.path.splitext(audio_files[0].name)[0]
    folder_name = os.path.basename(os.path.normpath(full_path))
    return _render_music_card(size, folder_name, title, artist or "", len(audio_files))


def _is_code_file(item: FileInfo) -> bool:
    lower = item.name.lower()
    if lower in LOCK_FILE_NAMES or lower.endswith(".lock"):
        return False
    if ".min." in lower or lower.endswith(".map"):
        return False
    if "generated" in lower:
        return False
    if item.ext in CODE_EXTS:
        return True
    return item.ext == "" and lower in CODE_NAMES


def _code_score(item: FileInfo) -> float:
    lower = item.name.lower()
    stem = os.path.splitext(lower)[0]
    score = SOURCE_EXT_SCORE.get(item.ext, 2.0)
    if stem in {"main", "index", "app", "server", "router", "cli", "mod", "__init__"}:
        score -= 1.5
    if "readme" in stem:
        score -= 0.5
    return score


def _pick_code_files(files: List[FileInfo]) -> List[FileInfo]:
    candidates = [
        item for item in files
        if _is_code_file(item) and 8 <= item.size <= 2 * 1024 * 1024
    ]
    candidates.sort(key=lambda item: (_code_score(item), item.name.lower()))
    return candidates[:3]


def _read_code_snippet(path: str) -> Optional[str]:
    try:
        with open(path, "rb") as handle:
            data = handle.read(MAX_CODE_BYTES)
    except OSError:
        return None
    if not data or b"\x00" in data[:4096]:
        return None
    text = None
    for encoding in ("utf-8-sig", "gb18030"):
        try:
            text = data.decode(encoding)
            break
        except UnicodeDecodeError:
            continue
    if text is None:
        text = data.decode("utf-8", errors="replace")

    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    start = 0
    while start < len(lines) and not lines[start].strip():
        start += 1
    lines = [line.expandtabs(4)[:400] for line in lines[start:start + MAX_CODE_LINES]]
    if not lines:
        return None
    snippet = textwrap.dedent("\n".join(lines)).strip("\n")
    return snippet or None


def _token_color(ttype, Token) -> str:
    if ttype in Token.Comment:
        return "#6a9955"
    if ttype in Token.Keyword.Type:
        return "#4ec9b0"
    if ttype in Token.Keyword:
        return "#c586c0"
    if ttype in Token.Name.Function:
        return "#dcdcaa"
    if ttype in Token.Name.Class:
        return "#4ec9b0"
    if ttype in Token.Name.Decorator:
        return "#dcdcaa"
    if ttype in Token.Name.Builtin:
        return "#4fc1ff"
    if ttype in Token.Name.Tag:
        return "#569cd6"
    if ttype in Token.Name.Attribute:
        return "#9cdcfe"
    if ttype in Token.Name.Variable:
        return "#9cdcfe"
    if ttype in Token.String:
        return "#ce9178"
    if ttype in Token.Number:
        return "#b5cea8"
    if ttype in Token.Operator:
        return "#d4d4d4"
    if ttype in Token.Error:
        return "#f44747"
    return "#d4d4d4"


def _draw_code_line(draw, x: float, y: float, fragments, mono_font, cjk_font, max_x: float):
    for text, color in fragments:
        index = 0
        while index < len(text):
            if x >= max_x:
                return
            is_cjk = ord(text[index]) >= 0x2E80
            end = index + 1
            while end < len(text) and (ord(text[end]) >= 0x2E80) == is_cjk:
                end += 1
            run = text[index:end]
            font = cjk_font if is_cjk else mono_font
            width = draw.textlength(run, font=font)
            if x + width <= max_x:
                draw.text((x, y), run, font=font, fill=color)
                x += width
            else:
                for char in run:
                    char_font = cjk_font if ord(char) >= 0x2E80 else mono_font
                    char_width = draw.textlength(char, font=char_font)
                    if x + char_width > max_x:
                        return
                    draw.text((x, y), char, font=char_font, fill=color)
                    x += char_width
            index = end


def _render_code_preview(item: FileInfo, snippet: str, size: int) -> Image.Image:
    from pygments import lex
    from pygments.lexers import get_lexer_for_filename
    from pygments.lexers.special import TextLexer
    from pygments.token import Token
    from pygments.util import ClassNotFound

    try:
        lexer = get_lexer_for_filename(item.name, snippet)
    except ClassNotFound:
        lexer = TextLexer()
    try:
        tokens = list(lex(snippet, lexer))
    except Exception:
        tokens = [(Token.Text, snippet)]

    token_lines = [[]]
    for ttype, value in tokens:
        color = _token_color(ttype, Token)
        value = value.replace("\r", "")
        parts = value.split("\n")
        for index, part in enumerate(parts):
            if index > 0:
                token_lines.append([])
            if part:
                token_lines[-1].append((part, color))

    canvas = Image.new("RGB", (size, size), DARK_BG)
    draw = ImageDraw.Draw(canvas)
    header_height = max(18, int(round(size * 0.10)))
    draw.rectangle((0, 0, size, header_height), fill=DARK_PANEL)
    draw.line((0, header_height, size, header_height), fill=(38, 43, 54), width=1)

    pad = max(4, int(round(size * 0.02)))
    dot_radius = max(2, int(size * 0.012))
    dot_color = (86, 156, 214)
    draw.ellipse(
        (pad + dot_radius, header_height / 2 - dot_radius, pad + dot_radius * 3, header_height / 2 + dot_radius),
        fill=dot_color,
    )
    title_font = _font(max(7, size * 0.032), "mono", bold=True)
    title_x = pad + dot_radius * 4
    title = _fit_text(draw, item.name, title_font, max(10, int(size - title_x - pad)))
    draw.text((title_x, header_height / 2), title, font=title_font, fill=(201, 209, 217), anchor="lm")

    font_px = max(7, int(round(size * 0.030)))
    mono_font = _font(font_px, "mono")
    cjk_font = _font(font_px, "ui")
    line_height = max(9, int(round(font_px * 1.45)))
    body_top = header_height + max(3, int(size * 0.015))
    gutter_width = max(14, int(round(size * 0.085)))
    text_left = gutter_width + pad
    max_x = size - pad
    visible_lines = max(1, (size - body_top - max(2, int(size * 0.01))) // line_height)

    for index, fragments in enumerate(token_lines[:visible_lines]):
        y = body_top + index * line_height
        number_text = str(index + 1)
        number_font = _font(max(6, font_px - 2), "mono")
        number_width = draw.textlength(number_text, font=number_font)
        draw.text(
            (gutter_width - pad / 2 - number_width, y),
            number_text,
            font=number_font,
            fill=(78, 88, 102),
        )
        _draw_code_line(draw, text_left, y, fragments, mono_font, cjk_font, max_x)
    draw.line((gutter_width, header_height + 1, gutter_width, size), fill=(27, 33, 43), width=1)
    return canvas


def _build_code_preview(files: List[FileInfo], size: int) -> Optional[Image.Image]:
    try:
        import pygments  # noqa: F401
    except ImportError:
        return None
    for item in _pick_code_files(files):
        snippet = _read_code_snippet(item.path)
        if not snippet:
            continue
        try:
            return _render_code_preview(item, snippet, size)
        except Exception:
            continue
    return None


_CARD_CATEGORIES = {
    "pdf": ("PDF", (239, 68, 68)),
    "doc": ("DOC", (59, 130, 246)),
    "docx": ("DOC", (59, 130, 246)),
    "odt": ("DOC", (59, 130, 246)),
    "rtf": ("DOC", (59, 130, 246)),
    "xls": ("XLS", (34, 197, 94)),
    "xlsx": ("XLS", (34, 197, 94)),
    "csv": ("CSV", (34, 197, 94)),
    "ods": ("XLS", (34, 197, 94)),
    "ppt": ("PPT", (249, 115, 22)),
    "pptx": ("PPT", (249, 115, 22)),
    "odp": ("PPT", (249, 115, 22)),
    "zip": ("ZIP", (217, 119, 6)),
    "rar": ("ZIP", (217, 119, 6)),
    "7z": ("ZIP", (217, 119, 6)),
    "tar": ("ZIP", (217, 119, 6)),
    "gz": ("ZIP", (217, 119, 6)),
    "bz2": ("ZIP", (217, 119, 6)),
    "xz": ("ZIP", (217, 119, 6)),
    "txt": ("TXT", (148, 163, 184)),
    "md": ("MD", (148, 163, 184)),
    "log": ("LOG", (148, 163, 184)),
    "exe": ("APP", (217, 70, 239)),
    "msi": ("APP", (217, 70, 239)),
    "apk": ("APK", (52, 211, 153)),
    "dmg": ("APP", (217, 70, 239)),
    "iso": ("ISO", (148, 163, 184)),
}
_CARD_FALLBACK_PALETTE = [
    (56, 189, 248),
    (167, 139, 250),
    (52, 211, 153),
    (251, 146, 60),
    (244, 114, 182),
    (250, 204, 21),
]


def _file_category(item: FileInfo):
    ext = item.ext.lstrip(".")
    if ext in _CARD_CATEGORIES:
        return _CARD_CATEGORIES[ext]
    label = ext.upper()[:4] if ext else "FILE"
    seed = hashlib.md5(ext.encode("utf-8")).digest()[0]
    return label, _CARD_FALLBACK_PALETTE[seed % len(_CARD_FALLBACK_PALETTE)]


def _pick_card_files(files: List[FileInfo]) -> List[FileInfo]:
    files = [item for item in files if item.size >= 0][:MAX_TILES * 4]
    selected: List[FileInfo] = []
    seen_categories = set()
    seen_paths = set()
    for item in files:
        label, _ = _file_category(item)
        if label in seen_categories:
            continue
        selected.append(item)
        seen_categories.add(label)
        seen_paths.add(item.path)
        if len(selected) >= MAX_TILES:
            return selected
    if len(selected) < MAX_TILES:
        for item in _spread(files, MAX_TILES * 2):
            if item.path in seen_paths:
                continue
            selected.append(item)
            seen_paths.add(item.path)
            if len(selected) >= MAX_TILES:
                break
    return selected


def _draw_file_card(draw: ImageDraw.ImageDraw, rect, item: FileInfo, canvas_size: int):
    x, y, width, height = rect
    label, color = _file_category(item)
    pad = max(5, int(min(width, height) * 0.09))
    radius = max(4, int(min(width, height) * 0.08))
    background = _mix_color(color, (18, 21, 29), 0.83)
    border = _mix_color(color, background, 0.45)
    draw.rounded_rectangle(
        (x + pad / 2, y + pad / 2, x + width - pad / 2, y + height - pad / 2),
        radius=radius,
        fill=background,
        outline=border,
        width=max(1, int(min(width, height) / 180)),
    )

    badge_font = _font(max(8, min(width, height) * 0.105), "mono", bold=True)
    badge_width = draw.textlength(label, font=badge_font)
    badge_height = max(14, int(min(width, height) * 0.18))
    badge_pad_x = max(4, int(min(width, height) * 0.045))
    badge_x = x + pad + pad / 2
    badge_y = y + pad + pad / 2
    draw.rounded_rectangle(
        (badge_x, badge_y, badge_x + badge_width + badge_pad_x * 2, badge_y + badge_height),
        radius=max(2, badge_height // 4),
        fill=color,
    )
    draw.text(
        (badge_x + badge_pad_x, badge_y + badge_height / 2),
        label,
        font=badge_font,
        fill=(15, 18, 24),
        anchor="lm",
    )

    name_font = _font(max(7, min(width, height) * 0.070), "ui")
    name_top = badge_y + badge_height + max(4, int(min(width, height) * 0.055))
    max_text_width = max(10, int(width - pad * 2))
    lines = _wrap_text(draw, item.name, name_font, max_text_width, max_lines=2)
    line_height = max(9, int(min(width, height) * 0.085))
    for index, line in enumerate(lines):
        line_y = name_top + index * line_height
        if line_y + line_height > y + height - pad / 2:
            break
        draw.text((x + pad, line_y), line, font=name_font, fill=(214, 222, 234))


def _build_file_cards(files: List[FileInfo], size: int) -> Optional[Image.Image]:
    # 媒体文件只参与媒体拼图；生成失败时不再退化成普通文件卡片。
    card_files = [item for item in files if item.ext not in MEDIA_EXTS]
    selected = _pick_card_files(card_files)
    if not selected:
        return None
    canvas = Image.new("RGB", (size, size), (15, 18, 25))
    draw = ImageDraw.Draw(canvas)
    rects = _tile_rects(len(selected), size)
    for item, rect in zip(selected, rects):
        _draw_file_card(draw, rect, item, size)
    return canvas


def _build_non_media_preview(full_path: str, files: List[FileInfo], size: int) -> Optional[Image.Image]:
    audio_files = _pick_audio_files(files)
    if audio_files:
        try:
            return _build_music_preview(full_path, audio_files, size)
        except Exception:
            pass

    code_files = _pick_code_files(files)
    if code_files:
        code_preview = _build_code_preview(code_files, size)
        if code_preview is not None:
            return code_preview

    return _build_file_cards(files, size)


def _build_local_preview(
    full_path: str,
    files: List[FileInfo],
    size: int,
    deferred: Optional[List[str]] = None,
) -> Optional[Image.Image]:
    """只用当前目录的文件生成预览，不再向下递归目录。"""
    direct = _build_direct_media(files, size, deferred)
    if direct is not None:
        return direct
    return _build_non_media_preview(full_path, files, size)


def _collect_leaf_previews(
    subdirs: List[str],
    size: int,
    budget: ScanBudget,
    deferred: Optional[List[str]] = None,
) -> List[Image.Image]:
    """有界扫描后代目录，直接读取叶子内容生成小图，不写中间层目录缩略图缓存。"""
    results: List[Image.Image] = []

    def visit(directory: str, depth: int):
        if len(results) >= MAX_TILES:
            return
        if not budget.take_dir():
            return
        snapshot = scan_directory(directory, budget)
        preview = _build_local_preview(directory, snapshot.files, size, deferred)
        if preview is not None:
            results.append(preview)
            return
        if depth >= MAX_LEAF_SCAN_DEPTH or not snapshot.subdirs:
            return
        for child in snapshot.subdirs:
            if len(results) >= MAX_TILES:
                return
            if budget.dirs >= budget.max_dirs:
                return
            visit(child, depth + 1)

    for child in _spread(subdirs, MAX_CHILD_DIRS):
        if len(results) >= MAX_TILES:
            break
        if budget.dirs >= budget.max_dirs:
            break
        visit(child, 1)
    return results


def build_folder_thumbnail(
    full_path: str,
    size: int = 128,
    shallow: bool = False,
    *,
    budget: Optional[ScanBudget] = None,
    load_cached_child: Optional[Callable[[str, int], Optional[Image.Image]]] = None,
    deferred: Optional[List[str]] = None,
) -> Optional[Image.Image]:
    """生成目录内容预览；没有可用内容时返回 None。"""
    if not os.path.isdir(full_path):
        return None
    try:
        size = int(size)
    except (TypeError, ValueError):
        size = 128
    size = max(32, min(1024, size))
    if budget is None:
        budget = ScanBudget()

    snapshot = scan_directory(full_path, budget)

    direct = _build_direct_media(snapshot.files, size, deferred)
    if direct is not None:
        return direct

    if snapshot.subdirs:
        child_size = max(64, size // 2)

        # 优先复用已经缓存好的子目录缩略图，不触发子目录重新生成。
        if load_cached_child is not None:
            cached_images: List[Image.Image] = []
            for child_path in _spread(snapshot.subdirs, MAX_CHILD_DIRS):
                try:
                    child_image = load_cached_child(child_path, child_size)
                except Exception:
                    child_image = None
                if child_image is not None:
                    cached_images.append(child_image)
                    if len(cached_images) >= MAX_TILES:
                        break
            if cached_images:
                return compose_tiles(cached_images, size)

        # 没有子目录缓存时，只做一次有界扫描直接读取叶子内容拼图。
        leaf_images = _collect_leaf_previews(snapshot.subdirs, child_size, budget, deferred)
        if leaf_images:
            return compose_tiles(leaf_images, size)

    return _build_non_media_preview(full_path, snapshot.files, size)
