"""目录缩略图策略测试：媒体拼图、子目录回退、代码/音乐/文件卡片和负缓存。"""

import io
import os
import tempfile
import unittest
from unittest import mock

from fastapi import HTTPException
from PIL import Image

from src.webdav.FolderThumb import (
    ScanBudget,
    build_folder_thumbnail,
)
from src.webdav.Thumb import getFloderThumb, remove_cache, save_cache


def save_image(path, color, size=(160, 120)):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    Image.new("RGB", size, color).save(path, format="PNG")


class FolderThumbTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="dragon-folder-thumb-test-")
        self.created_dirs = []

    def tearDown(self):
        for path in self.created_dirs:
            remove_cache(path)
        try:
            import shutil

            shutil.rmtree(self.root, ignore_errors=True)
        except Exception:
            pass

    def make_dir(self, name):
        path = os.path.join(self.root, name)
        os.makedirs(path, exist_ok=True)
        self.created_dirs.append(path)
        return path

    def test_two_images_are_both_visible(self):
        folder = self.make_dir("two")
        save_image(os.path.join(folder, "a.png"), (255, 0, 0))
        save_image(os.path.join(folder, "b.png"), (0, 255, 0))
        image = build_folder_thumbnail(folder, 128)
        self.assertIsNotNone(image)
        self.assertEqual(image.size, (128, 128))
        self.assertGreater(image.getpixel((30, 64))[0], 200)
        self.assertGreater(image.getpixel((98, 64))[1], 200)

    def test_four_images_mosaic(self):
        folder = self.make_dir("four")
        colors = [(255, 0, 0), (0, 255, 0), (0, 0, 255), (255, 255, 0)]
        for index, color in enumerate(colors):
            save_image(os.path.join(folder, f"{index}.png"), color)
        image = build_folder_thumbnail(folder, 128)
        self.assertIsNotNone(image)
        self.assertGreater(image.getpixel((30, 30))[0], 200)
        self.assertGreater(image.getpixel((98, 30))[1], 200)
        self.assertGreater(image.getpixel((30, 98))[2], 200)
        self.assertGreater(image.getpixel((98, 98))[0], 200)
        self.assertGreater(image.getpixel((98, 98))[1], 200)

    def test_subdirectories_fallback(self):
        parent = self.make_dir("parent")
        left = os.path.join(parent, "left")
        right = os.path.join(parent, "right")
        self.created_dirs.extend([left, right])
        save_image(os.path.join(left, "a.png"), (255, 0, 0))
        save_image(os.path.join(right, "b.png"), (0, 0, 255))
        data = getFloderThumb(parent, 128)
        image = Image.open(data)
        image.load()
        self.assertGreater(image.getpixel((30, 64))[0], 180)
        self.assertGreater(image.getpixel((98, 64))[2], 180)

    def test_ignored_and_empty_directories(self):
        folder = self.make_dir("ignored")
        save_image(os.path.join(folder, "node_modules", "a.png"), (255, 0, 0))
        self.assertIsNone(build_folder_thumbnail(folder, 128))
        self.assertIsNone(build_folder_thumbnail(self.make_dir("empty"), 128))

    def test_child_dir_budget(self):
        parent = self.make_dir("budget")
        os.makedirs(os.path.join(parent, "a_empty"))
        save_image(os.path.join(parent, "b_image", "a.png"), (255, 0, 0))
        budget = ScanBudget(max_entries=50, max_dirs=1)
        self.assertIsNone(build_folder_thumbnail(parent, 128, budget=budget))

    def test_code_preview(self):
        folder = self.make_dir("code")
        with open(os.path.join(folder, "main.py"), "w", encoding="utf-8") as handle:
            handle.write(
                "import os\n\n"
                "def main():\n"
                "    # 中文注释\n"
                "    print('hello', 123)\n"
                "    return True\n"
            )
        image = build_folder_thumbnail(folder, 256)
        self.assertIsNotNone(image)
        self.assertEqual(image.size, (256, 256))
        colors = image.convert("RGB").getcolors(maxcolors=100000)
        self.assertGreater(len(colors), 5)

    def test_music_card_fallback(self):
        folder = self.make_dir("music")
        with open(os.path.join(folder, "song.mp3"), "wb") as handle:
            handle.write(b"not a real mp3")
        image = build_folder_thumbnail(folder, 256)
        self.assertIsNotNone(image)
        self.assertEqual(image.size, (256, 256))
        colors = image.convert("RGB").getcolors(maxcolors=100000)
        self.assertGreater(len(colors), 20)

    def test_file_type_cards(self):
        folder = self.make_dir("docs")
        for name in ("readme.pdf", "report.docx", "data.zip", "notes.txt"):
            with open(os.path.join(folder, name), "wb") as handle:
                handle.write(b"x" * 20)
        image = build_folder_thumbnail(folder, 256)
        self.assertIsNotNone(image)
        self.assertEqual(image.size, (256, 256))
        colors = image.convert("RGB").getcolors(maxcolors=100000)
        self.assertGreater(len(colors), 10)

    def test_negative_cache_invalidated_when_content_added(self):
        folder = self.make_dir("negative")
        with self.assertRaises(HTTPException) as context:
            getFloderThumb(folder, 128)
        self.assertEqual(context.exception.status_code, 404)

        save_image(os.path.join(folder, "new.png"), (0, 255, 0))
        data = getFloderThumb(folder, 128)
        image = Image.open(data)
        image.load()
        self.assertEqual(image.size, (128, 128))

    def test_folder_preview_never_runs_ffmpeg_and_uses_cached_video(self):
        folder = self.make_dir("video")
        path = os.path.join(folder, "clip.mp4")
        with open(path, "wb") as handle:
            handle.write(b"not a real mp4")
        self.created_dirs.append(path)
        with mock.patch(
            "src.webdav.Thumb.getVideoThumb",
            side_effect=AssertionError("folder preview must not call ffmpeg"),
        ):
            with self.assertRaises(HTTPException) as context:
                getFloderThumb(folder, 128)
            self.assertEqual(context.exception.status_code, 404)

            # 模拟视频卡片已经生成并缓存了视频帧，目录预览应直接复用。
            buffer = io.BytesIO()
            Image.new("RGB", (128, 128), (200, 80, 40)).save(buffer, format="PNG")
            buffer.seek(0)
            save_cache(path, 128, buffer)
            data = getFloderThumb(folder, 128)
            image = Image.open(data)
            image.load()
            self.assertEqual(image.size, (128, 128))

    def test_cached_child_previews_are_reused_without_regenerating(self):
        parent = self.make_dir("cached-parent")
        left = os.path.join(parent, "left")
        right = os.path.join(parent, "right")
        self.created_dirs.extend([left, right])
        save_image(os.path.join(left, "a.png"), (255, 0, 0))
        save_image(os.path.join(right, "b.png"), (0, 0, 255))

        # 先让两个子目录各自生成并缓存缩略图。
        getFloderThumb(left, 128)
        getFloderThumb(right, 128)

        with mock.patch(
            "src.webdav.FolderThumb._load_media_thumb",
            side_effect=AssertionError("parent should reuse cached child thumbnails"),
        ):
            data = getFloderThumb(parent, 128)
            image = Image.open(data)
            image.load()
            self.assertEqual(image.size, (128, 128))
            self.assertGreater(image.getpixel((30, 64))[0], 180)
            self.assertGreater(image.getpixel((98, 64))[2], 180)


if __name__ == "__main__":
    unittest.main()
