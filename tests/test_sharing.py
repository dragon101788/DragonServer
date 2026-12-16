from __future__ import annotations

import io
import os
import shutil
import tempfile
import time
import unittest
import zipfile

from fastapi import FastAPI
from fastapi.testclient import TestClient

import src.account as account
import src.webdav.WebdavService as WebdavService
from src.sharing import access, api, bundle, config, store, tokens
from src.sharing.hosting import ShareHostMiddleware


class SharingTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="dragon-share-test-")
        self.old_account_dir = account.ACCOUNT_DIR
        account.ACCOUNT_DIR = os.path.join(self.tmp, "account")
        os.makedirs(account.ACCOUNT_DIR, exist_ok=True)
        WebdavService.userconfig.clear()
        os.environ["DRAGON_SHARE_HOST"] = "share.test"
        os.environ["DRAGON_SHARE_DB"] = os.path.join(self.tmp, "shares.db")
        os.environ["DRAGON_SHARE_KEY_FILE"] = os.path.join(self.tmp, "signing.key")
        store.reset_for_tests()
        tokens.reset_cache_for_tests()

        self.owner = "alice"
        WebdavService.create_user_dav_config(self.owner)
        config_obj = WebdavService.get_user_config(self.owner)
        self.root = config_obj.get("path")
        os.makedirs(os.path.join(self.root, "public", "sub"), exist_ok=True)
        os.makedirs(os.path.join(self.root, "other"), exist_ok=True)
        with open(os.path.join(self.root, "public", "hello.txt"), "w", encoding="utf-8") as handle:
            handle.write("hello share\n第二行")
        with open(os.path.join(self.root, "public", "page.html"), "w", encoding="utf-8") as handle:
            handle.write("<script>alert(1)</script>")
        with open(os.path.join(self.root, "public", "sub", "data.bin"), "wb") as handle:
            handle.write(b"\x00\x01\x02binary")
        with open(os.path.join(self.root, "other", "secret.txt"), "w", encoding="utf-8") as handle:
            handle.write("secret")

        app = FastAPI()
        app.include_router(api.owner_router)
        app.include_router(api.public_router)
        app.add_middleware(ShareHostMiddleware)

        @app.get("/api/main-only")
        async def main_only():
            return {"ok": True}

        self.app = app
        self.main = TestClient(app, base_url="https://main.test")
        self.share = TestClient(app, base_url="https://share.test")
        self.auth = {"Authorization": f"Bearer {account.create_access_token({'username': self.owner})}"}

    def tearDown(self):
        account.ACCOUNT_DIR = self.old_account_dir
        WebdavService.userconfig.clear()
        store.reset_for_tests()
        tokens.reset_cache_for_tests()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def create_share(self, path: str, **extra) -> dict:
        permissions = extra.pop("permissions", {"preview": True, "download": True, "bundle": True})
        body = {
            "path": path,
            "expires_at": int(time.time()) + 3600,
            "allow_preview": bool(permissions.get("preview", True)),
            "allow_download": bool(permissions.get("download", True)),
            "allow_bundle": bool(permissions.get("bundle", True)),
        }
        body.update(extra)
        response = self.main.post("/api/shares", json=body, headers=self.auth)
        self.assertEqual(response.status_code, 201, response.text)
        return response.json()

    def open_session(self, url: str, client: TestClient | None = None) -> tuple[TestClient, dict]:
        target = client or self.share
        token = url.rsplit("/s/", 1)[1]
        response = target.post("/api/share/session", json={"token": token})
        self.assertEqual(response.status_code, 200, response.text)
        return target, response.json()

    # ---------------- 入口隔离 ----------------

    def test_host_isolation(self):
        record = self.create_share("/public")
        share_id = record["id"]
        self.assertEqual(self.main.get("/api/main-only").status_code, 200)
        self.assertEqual(self.share.get("/api/main-only").status_code, 404)
        self.assertEqual(self.main.get(f"/api/share/{share_id}/info").status_code, 404)
        self.assertEqual(self.main.get("/s/anything").status_code, 404)
        self.assertEqual(self.share.get("/api/shares", headers=self.auth).status_code, 404)
        self.assertEqual(self.share.get("/s/x").status_code, 404)  # 最小应用里没有壳页面

    # ---------------- 单文件 ----------------

    def test_single_file_preview_download_and_scope(self):
        record = self.create_share("/public/hello.txt")
        self.assertTrue(record["url"].startswith("https://share.test/s/"))
        client, info = self.open_session(record["url"])
        self.assertEqual(info["kind"], "file")
        share_id = record["id"]
        response = client.get(f"/api/share/{share_id}/file", params={"mode": "preview"})
        self.assertEqual(response.status_code, 200)
        self.assertIn("hello share", response.text)
        self.assertEqual(response.headers["x-content-type-options"], "nosniff")
        self.assertIn("inline", response.headers["content-disposition"])

        response = client.get(f"/api/share/{share_id}/file", params={"mode": "download"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["content-type"], "application/octet-stream")
        self.assertIn("attachment", response.headers["content-disposition"])

        # 单文件分享不能列目录，也不能访问同目录的其他文件。
        self.assertEqual(client.get(f"/api/share/{share_id}/list").status_code, 404)
        self.assertEqual(
            client.get(f"/api/share/{share_id}/file", params={"path": "page.html", "mode": "preview"}).status_code,
            404,
        )

    def test_dangerous_types_never_preview_inline(self):
        record = self.create_share("/public/page.html")
        client, _info = self.open_session(record["url"])
        response = client.get(f"/api/share/{record['id']}/file", params={"mode": "preview"})
        # .html 只作为纯文本预览。
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.headers["content-type"].startswith("text/plain"))
        self.assertEqual(response.headers["x-content-type-options"], "nosniff")
        download = client.get(
            f"/api/share/{record['id']}/file", params={"path": "", "mode": "download"}
        )
        self.assertEqual(download.headers["content-type"], "application/octet-stream")
        self.assertIn("attachment", download.headers["content-disposition"])

    def test_range_request(self):
        record = self.create_share("/public/hello.txt")
        client, _info = self.open_session(record["url"])
        response = client.get(
            f"/api/share/{record['id']}/file",
            params={"mode": "download"},
            headers={"Range": "bytes=0-4"},
        )
        self.assertEqual(response.status_code, 206)
        self.assertEqual(response.content, b"hello")

    # ---------------- 目录与权限 ----------------

    def test_sharing_root_does_not_reveal_username_or_internal_files(self):
        record = self.create_share("/")
        client, info = self.open_session(record["url"])
        self.assertNotIn(self.owner, info["title"])
        self.assertNotIn(self.owner, info["name"])
        listing = client.get(f"/api/share/{record['id']}/list").json()
        self.assertNotIn(self.owner, listing["name"])
        names = {item["name"] for item in listing["entries"]}
        self.assertNotIn("webdav.py", names)
        self.assertNotIn(".env", names)

    def test_directory_list_traversal_and_permissions(self):
        record = self.create_share("/public")
        client, info = self.open_session(record["url"])
        self.assertEqual(info["kind"], "dir")
        share_id = record["id"]
        listing = client.get(f"/api/share/{share_id}/list").json()
        names = {item["name"] for item in listing["entries"]}
        self.assertEqual(names, {"hello.txt", "page.html", "sub"})
        for bad in ("../other/secret.txt", "/other/secret.txt", "sub/../../other/secret.txt", "a\\b"):
            response = client.get(f"/api/share/{share_id}/file", params={"path": bad, "mode": "preview"})
            self.assertIn(response.status_code, (400, 404), bad)

        # 关掉预览和下载后，列目录仍可用，但读取被拒绝。
        self.main.patch(
            f"/api/shares/{share_id}",
            json={"allow_preview": False, "allow_download": False, "allow_bundle": False},
            headers=self.auth,
        )
        self.assertEqual(client.get(f"/api/share/{share_id}/list").status_code, 200)
        denied = client.get(f"/api/share/{share_id}/file", params={"mode": "preview"})
        self.assertEqual(denied.status_code, 403)
        denied = client.get(f"/api/share/{share_id}/file", params={"mode": "download"})
        self.assertEqual(denied.status_code, 403)

    def test_bundle_selected_files(self):
        record = self.create_share("/public")
        client, info = self.open_session(record["url"])
        self.assertTrue(info["permissions"]["bundle"])
        share_id = record["id"]
        response = client.post(
            f"/api/share/{share_id}/bundle",
            json={"paths": ["hello.txt", "sub"]},
        )
        self.assertEqual(response.status_code, 200, response.text)
        ticket_url = response.json()["url"]
        download = client.get(ticket_url)
        self.assertEqual(download.status_code, 200, download.text)
        archive = zipfile.ZipFile(io.BytesIO(download.content))
        self.assertEqual(sorted(archive.namelist()), ["hello.txt", "sub/data.bin"])
        self.assertEqual(archive.read("hello.txt").decode("utf-8").splitlines(), ["hello share", "第二行"])
        # 票据只能用一次。
        self.assertEqual(client.get(ticket_url).status_code, 404)

    def test_junction_escape_is_blocked(self):
        link = os.path.normpath(os.path.join(self.root, "public", "escape"))
        target = os.path.normpath(os.path.join(self.root, "other"))
        if os.name == "nt":
            import subprocess

            result = subprocess.run(
                ["cmd", "/c", "mklink", "/J", link, target],
                capture_output=True,
                text=True,
                check=False,
            )
            if result.returncode != 0:
                self.skipTest("当前环境不能创建目录联接")
        else:
            os.symlink(target, link, target_is_directory=True)
        record = self.create_share("/public")
        client, _info = self.open_session(record["url"])
        listing = client.get(f"/api/share/{record['id']}/list").json()
        self.assertNotIn("escape", {item["name"] for item in listing["entries"]})
        response = client.get(
            f"/api/share/{record['id']}/file",
            params={"path": "escape/secret.txt", "mode": "preview"},
        )
        self.assertEqual(response.status_code, 404)

        # 直接通过 URL 选择联接目录打包时，同样不会带入根外文件。
        response = client.post(f"/api/share/{record['id']}/bundle", json={"paths": ["escape"]})
        self.assertEqual(response.status_code, 404)

    def test_bundle_limits(self):
        record = self.create_share("/public")
        client, _info = self.open_session(record["url"])
        old_files = config.max_bundle_files
        config.max_bundle_files = lambda: 1
        try:
            response = client.post(
                f"/api/share/{record['id']}/bundle",
                json={"paths": ["hello.txt", "sub"]},
            )
            self.assertEqual(response.status_code, 413)
        finally:
            config.max_bundle_files = old_files

    def test_bundle_requires_permission(self):
        record = self.create_share("/public", permissions={"preview": True, "download": True, "bundle": False})
        client, info = self.open_session(record["url"])
        self.assertFalse(info["permissions"]["bundle"])
        response = client.post(f"/api/share/{record['id']}/bundle", json={"paths": ["hello.txt"]})
        self.assertEqual(response.status_code, 403)

    # ---------------- 生命周期 ----------------

    def test_reset_link_invalidates_old_link_and_session(self):
        record = self.create_share("/public")
        client, _info = self.open_session(record["url"])
        self.assertEqual(client.get(f"/api/share/{record['id']}/list").status_code, 200)

        rotated = self.main.post(f"/api/shares/{record['id']}/reset-link", headers=self.auth)
        self.assertEqual(rotated.status_code, 200)
        new_url = rotated.json()["url"]
        self.assertNotEqual(new_url, record["url"])
        # 旧会话下一次请求立即失效。
        self.assertEqual(client.get(f"/api/share/{record['id']}/list").status_code, 404)
        # 新链接可以建立新会话。
        fresh, _info = self.open_session(new_url, TestClient(self.app, base_url="https://share.test"))
        self.assertEqual(fresh.get(f"/api/share/{record['id']}/list").status_code, 200)

    def test_disable_and_delete(self):
        record = self.create_share("/public")
        client, _info = self.open_session(record["url"])
        self.main.patch(f"/api/shares/{record['id']}", json={"enabled": False}, headers=self.auth)
        self.assertEqual(client.get(f"/api/share/{record['id']}/list").status_code, 404)
        self.main.patch(f"/api/shares/{record['id']}", json={"enabled": True}, headers=self.auth)
        self.assertEqual(client.get(f"/api/share/{record['id']}/list").status_code, 200)
        self.main.delete(f"/api/shares/{record['id']}", headers=self.auth)
        self.assertEqual(client.get(f"/api/share/{record['id']}/list").status_code, 404)

    def test_expiry(self):
        record = self.create_share("/public")
        client, _info = self.open_session(record["url"])
        past = int(time.time()) - 5
        with store._connect() as conn:
            conn.execute("UPDATE shares SET expires_at = ? WHERE id = ?", (past, record["id"]))
        response = client.get(f"/api/share/{record['id']}/list")
        self.assertEqual(response.status_code, 410)
        self.assertEqual(response.json()["detail"]["code"], "expired")
        token = record["url"].rsplit("/s/", 1)[1]
        response = TestClient(self.app, base_url="https://share.test").post(
            "/api/share/session", json={"token": token}
        )
        self.assertEqual(response.status_code, 410)

    def test_owner_deleted_or_source_removed(self):
        record = self.create_share("/public")
        client, _info = self.open_session(record["url"])
        shutil.rmtree(os.path.join(self.root, "public"))
        self.assertEqual(client.get(f"/api/share/{record['id']}/list").status_code, 404)

        # 新建一个分享，然后删除账号目录（模拟删除用户）。
        os.makedirs(os.path.join(self.root, "public"), exist_ok=True)
        with open(os.path.join(self.root, "public", "hello.txt"), "w", encoding="utf-8") as handle:
            handle.write("again")
        record2 = self.create_share("/public")
        client2, _info = self.open_session(record2["url"], TestClient(self.app, base_url="https://share.test"))
        shutil.rmtree(os.path.join(account.ACCOUNT_DIR, self.owner))
        WebdavService.userconfig.clear()
        self.assertEqual(client2.get(f"/api/share/{record2['id']}/list").status_code, 404)

    def test_status_listing(self):
        record = self.create_share("/public")
        listing = self.main.get("/api/shares", headers=self.auth)
        self.assertEqual(listing.status_code, 200)
        item = listing.json()["shares"][0]
        self.assertEqual(item["id"], record["id"])
        self.assertEqual(item["status"], "active")
        self.assertEqual(item["path"], "/public")

    def test_unconfigured_share_host_disables_public(self):
        os.environ["DRAGON_SHARE_HOST"] = ""
        # 测试环境里没有配置站点域名时，视为未配置。
        old_cfg = config.config_obj.config.get("public_host")
        config.config_obj.config["public_host"] = ""
        try:
            response = self.main.get("/api/main-only")
            self.assertEqual(response.status_code, 200)
            self.assertEqual(self.share.get("/api/main-only").status_code, 200)
        finally:
            config.config_obj.config["public_host"] = old_cfg
            os.environ["DRAGON_SHARE_HOST"] = "share.test"

    # ---------------- 影音视图与字幕 / 文档预览 ----------------

    def test_view_mode_validation_and_theater_listing(self):
        public_dir = os.path.join(self.root, "public")
        for name, content in {
            "movie.mp4": b"fake-mp4",
            "song.mp3": b"fake-mp3",
            "cover.jpg": b"fake-jpg",
            "readme.md": b"# notes",
            "deck.pdf": b"%PDF-1.4",
            "doc.docx": b"fake-docx",
            "sheet.xlsx": b"fake-xlsx",
        }.items():
            with open(os.path.join(public_dir, name), "wb") as handle:
                handle.write(content)
        with open(os.path.join(public_dir, "movie.zh.srt"), "w", encoding="utf-8") as handle:
            handle.write("1\n00:00:00,000 --> 00:00:01,000\n你好\n")
        with open(os.path.join(public_dir, "movie.vtt"), "w", encoding="utf-8") as handle:
            handle.write("WEBVTT\n")

        record = self.create_share("/public", view_mode="theater")
        self.assertEqual(record["view_mode"], "theater")
        client, info = self.open_session(record["url"])
        self.assertEqual(info["view_mode"], "theater")
        listing = client.get(f"/api/share/{record['id']}/list").json()
        names = [item["name"] for item in listing["entries"]]
        self.assertEqual(names, ["movie.mp4", "song.mp3"])
        self.assertEqual({item["preview_kind"] for item in listing["entries"]}, {"video", "audio"})
        movie = next(item for item in listing["entries"] if item["name"] == "movie.mp4")
        subtitle_names = [item["name"] for item in movie["subtitles"]]
        self.assertEqual(subtitle_names, ["movie.vtt", "movie.zh.srt"])
        self.assertEqual({item["type"] for item in movie["subtitles"]}, {"vtt", "srt"})

        # 字幕文件允许预览，其他类型的文件在影音视图里不暴露。
        sub = client.get(
            f"/api/share/{record['id']}/file",
            params={"path": "movie.zh.srt", "mode": "preview"},
        )
        self.assertEqual(sub.status_code, 200)
        self.assertIn("你好", sub.text)
        for path in ("readme.md", "cover.jpg", "deck.pdf"):
            self.assertEqual(
                client.get(
                    f"/api/share/{record['id']}/file",
                    params={"path": path, "mode": "preview"},
                ).status_code,
                404,
                path,
            )
        self.assertEqual(
            client.get(
                f"/api/share/{record['id']}/file",
                params={"path": "cover.jpg", "mode": "download"},
            ).status_code,
            404,
        )
        self.assertEqual(
            client.get(
                f"/api/share/{record['id']}/file",
                params={"path": "movie.mp4", "mode": "download"},
            ).status_code,
            200,
        )

        # 影音视图打包下载也只包含视频/音乐。
        bundle = client.post(
            f"/api/share/{record['id']}/bundle",
            json={"paths": ["movie.mp4", "song.mp3", "readme.md"]},
        )
        self.assertEqual(bundle.status_code, 200, bundle.text)
        download = client.get(bundle.json()["url"])
        self.assertEqual(download.status_code, 200)
        archive = zipfile.ZipFile(io.BytesIO(download.content))
        self.assertEqual(sorted(archive.namelist()), ["movie.mp4", "song.mp3"])

        # 旧视图仍可更新为影音；非法值返回 400。
        patched = self.main.patch(
            f"/api/shares/{record['id']}",
            json={"view_mode": "grid"},
            headers=self.auth,
        )
        self.assertEqual(patched.status_code, 200)
        self.assertEqual(patched.json()["view_mode"], "grid")
        bad = self.main.patch(
            f"/api/shares/{record['id']}",
            json={"view_mode": "unknown"},
            headers=self.auth,
        )
        self.assertEqual(bad.status_code, 400)
        self.assertEqual(
            self.main.post(
                "/api/shares",
                json={
                    "path": "/public",
                    "allow_preview": True,
                    "allow_download": True,
                    "allow_bundle": True,
                    "view_mode": "unknown",
                },
                headers=self.auth,
            ).status_code,
            400,
        )

    def test_create_share_defaults_to_preview_only(self):
        response = self.main.post(
            "/api/shares",
            json={"path": "/public", "view_mode": "theater"},
            headers=self.auth,
        )
        self.assertEqual(response.status_code, 201, response.text)
        payload = response.json()
        self.assertEqual(payload["permissions"], {"preview": True, "download": False, "bundle": False})
        self.assertEqual(payload["view_mode"], "theater")

    def test_document_preview_kinds_and_subtitles_in_normal_view(self):
        public_dir = os.path.join(self.root, "public")
        files = {
            "movie.mp4": b"fake-mp4",
            "movie.zh.srt": b"1\n00:00:00,000 --> 00:00:01,000\nhello\n",
            "notes.csv": b"a,b\n1,2\n",
            "data.json": b'{"a": 1}',
            "doc.docx": b"fake-docx",
            "sheet.xlsx": b"fake-xlsx",
        }
        for name, content in files.items():
            with open(os.path.join(public_dir, name), "wb") as handle:
                handle.write(content)
        record = self.create_share("/public")
        client, _info = self.open_session(record["url"])
        listing = client.get(f"/api/share/{record['id']}/list").json()
        kinds = {item["name"]: item.get("preview_kind") for item in listing["entries"]}
        self.assertEqual(kinds["notes.csv"], "csv")
        self.assertEqual(kinds["data.json"], "json")
        self.assertEqual(kinds["doc.docx"], "docx")
        self.assertEqual(kinds["sheet.xlsx"], "xlsx")
        self.assertEqual(kinds["movie.zh.srt"], "text")
        movie = next(item for item in listing["entries"] if item["name"] == "movie.mp4")
        self.assertEqual(movie["subtitles"][0]["label"], "zh")
        for path in ("notes.csv", "data.json", "doc.docx", "sheet.xlsx", "movie.zh.srt"):
            response = client.get(
                f"/api/share/{record['id']}/file",
                params={"path": path, "mode": "preview"},
            )
            self.assertEqual(response.status_code, 200, path)


if __name__ == "__main__":
    unittest.main()
