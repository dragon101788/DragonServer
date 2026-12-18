"""多客户端互联（P2P 控制面 + 信令/中继 + STUN）测试。"""

from __future__ import annotations

import json
import os
import shutil
import struct
import tempfile
import unittest

from fastapi import FastAPI
from fastapi.testclient import TestClient

import src.account as account
from src.p2p import store
from src.p2p.api import router as p2p_router
from src.p2p.hub import build_relay_frame, hub, parse_relay_incoming
from src.p2p.stun import MAGIC_COOKIE, handle_stun_packet


class P2PTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="dragon-p2p-test-")
        self.old_account_dir = account.ACCOUNT_DIR
        account.ACCOUNT_DIR = os.path.join(self.tmp, "account")
        for name in ("alice", "bob", "carol"):
            os.makedirs(os.path.join(account.ACCOUNT_DIR, name), exist_ok=True)
        os.environ["DRAGON_P2P_DB"] = os.path.join(self.tmp, "p2p.db")
        store.reset_for_tests()
        hub.clear()
        app = FastAPI()
        app.include_router(p2p_router)
        self.client = TestClient(app)
        self.alice_auth = self.auth("alice")
        self.bob_auth = self.auth("bob")

    def tearDown(self):
        hub.clear()
        store.reset_for_tests()
        account.ACCOUNT_DIR = self.old_account_dir
        os.environ.pop("DRAGON_P2P_DB", None)
        shutil.rmtree(self.tmp, ignore_errors=True)

    @staticmethod
    def auth(username: str) -> dict:
        token = account.create_access_token({"username": username})
        return {"Authorization": f"Bearer {token}"}

    def register(self, auth: dict, name: str, platform: str = "desktop") -> tuple[dict, str]:
        response = self.client.post(
            "/api/p2p/devices/register",
            json={"name": name, "platform": platform},
            headers=auth,
        )
        self.assertEqual(response.status_code, 200, response.text)
        data = response.json()
        return data["device"], data["token"]

    @staticmethod
    def device_headers(device: dict, token: str) -> dict:
        return {"X-P2P-Device": device["id"], "X-P2P-Token": token}

    def set_shares(self, device: dict, token: str, shares: list[dict]):
        response = self.client.put(
            "/api/p2p/me/shares",
            json={"shares": shares},
            headers=self.device_headers(device, token),
        )
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["shares"]


class P2PControlPlaneTests(P2PTestBase):
    def test_register_and_token_rotation(self):
        device, token = self.register(self.alice_auth, "书房电脑")
        self.assertTrue(device["id"].startswith("dev_"))
        self.assertTrue(device["allow_remote"])
        me = self.client.get("/api/p2p/me", headers=self.device_headers(device, token))
        self.assertEqual(me.status_code, 200)
        self.assertEqual(me.json()["name"], "书房电脑")
        # 错误 token 拒绝
        bad = self.client.get("/api/p2p/me", headers=self.device_headers(device, "bad"))
        self.assertEqual(bad.status_code, 401)
        # 轮换 token：旧 token 失效，设备 ID 不变
        rotated = self.client.post(
            "/api/p2p/devices/register",
            json={"device_id": device["id"], "name": "书房电脑", "platform": "desktop"},
            headers=self.alice_auth,
        )
        self.assertEqual(rotated.status_code, 200, rotated.text)
        new_token = rotated.json()["token"]
        self.assertNotEqual(new_token, token)
        self.assertEqual(
            self.client.get("/api/p2p/me", headers=self.device_headers(device, token)).status_code,
            401,
        )
        self.assertEqual(
            self.client.get("/api/p2p/me", headers=self.device_headers(device, new_token)).status_code,
            200,
        )
        # 重命名后重连注册不会把名称覆盖回系统默认名
        renamed = self.client.patch(
            f"/api/p2p/devices/{device['id']}",
            json={"name": "书房新电脑"},
            headers=self.alice_auth,
        )
        self.assertEqual(renamed.status_code, 200, renamed.text)
        again = self.client.post(
            "/api/p2p/devices/register",
            json={"device_id": device["id"], "name": "默认名称", "platform": "desktop"},
            headers=self.alice_auth,
        )
        self.assertEqual(again.status_code, 200, again.text)
        self.assertEqual(again.json()["device"]["name"], "书房新电脑")
        # 其他账号不能占用该设备 ID
        hijack = self.client.post(
            "/api/p2p/devices/register",
            json={"device_id": device["id"], "name": "x", "platform": "desktop"},
            headers=self.bob_auth,
        )
        self.assertEqual(hijack.status_code, 409)
        # 未知/已解绑的设备 ID 明确返回 404，而不是静默新建重复设备
        unknown = self.client.post(
            "/api/p2p/devices/register",
            json={"device_id": "dev_doesnotexist", "name": "x", "platform": "android"},
            headers=self.alice_auth,
        )
        self.assertEqual(unknown.status_code, 404)

    def test_shares_validation_and_preserve_ids(self):
        device, token = self.register(self.alice_auth, "书房电脑")
        shares = self.set_shares(
            device,
            token,
            [
                {"path": "C:\\Users\\dragon\\Documents", "label": "文档"},
                {"path": "D:\\Media\\", "label": "影音"},
            ],
        )
        self.assertEqual([item["label"] for item in shares], ["文档", "影音"])
        self.assertEqual(shares[1]["path"], "D:\\Media")
        first_id = shares[0]["id"]
        updated = self.set_shares(
            device,
            token,
            [
                {"path": "C:\\Users\\dragon\\Documents", "label": "文档（新）"},
                {"path": "E:\\Photos", "label": "照片"},
            ],
        )
        self.assertEqual(updated[0]["id"], first_id)
        self.assertEqual(updated[0]["label"], "文档（新）")
        self.assertNotEqual(updated[1]["id"], shares[1]["id"])
        # 非法路径
        bad = self.client.put(
            "/api/p2p/me/shares",
            json={"shares": [{"path": "relative/path"}]},
            headers=self.device_headers(device, token),
        )
        self.assertEqual(bad.status_code, 400)
        dup = self.client.put(
            "/api/p2p/me/shares",
            json={"shares": [{"path": "C:\\A"}, {"path": "c:\\a"}]},
            headers=self.device_headers(device, token),
        )
        self.assertEqual(dup.status_code, 400)

    def test_same_account_peers_and_toggle_allow_remote(self):
        desktop, desktop_token = self.register(self.alice_auth, "书房电脑", "desktop")
        phone, phone_token = self.register(self.alice_auth, "手机", "android")
        browser, _browser_token = self.register(self.alice_auth, "浏览器", "web")
        self.set_shares(
            desktop,
            desktop_token,
            [{"path": "C:\\Data\\Docs", "label": "文档"}],
        )
        peers = self.client.get("/api/p2p/peers", headers=self.alice_auth).json()["devices"]
        # 浏览器设备不作为被访问目标；没有共享目录的设备也不出现
        ids = [item["id"] for item in peers]
        self.assertEqual(ids, [desktop["id"]])
        self.assertTrue(peers[0]["is_own"])
        self.assertEqual(peers[0]["access"][0]["access"], "readwrite")
        self.assertEqual(peers[0]["access"][0]["label"], "文档")

        # 同账号另一台设备查询可访问权限
        access = self.client.get(
            f"/api/p2p/peer-access?peer={phone['id']}",
            headers=self.device_headers(desktop, desktop_token),
        )
        self.assertEqual(access.status_code, 200, access.text)
        self.assertEqual(len(access.json()["access"]), 1)
        self.assertEqual(access.json()["peer"]["username"], "alice")

        # 关闭「允许被远程访问」后互访与信令均失效
        patched = self.client.patch(
            f"/api/p2p/devices/{desktop['id']}",
            json={"allow_remote": False},
            headers=self.alice_auth,
        )
        self.assertEqual(patched.status_code, 200)
        self.assertEqual(
            self.client.get("/api/p2p/peers", headers=self.alice_auth).json()["devices"], []
        )
        access_after = self.client.get(
            f"/api/p2p/peer-access?peer={phone['id']}",
            headers=self.device_headers(desktop, desktop_token),
        )
        self.assertEqual(access_after.json()["access"], [])
        # 手机设备自己的访问能力不受对方关闭影响（方向性：provider 开关决定能否被访问）
        self.assertFalse(hub.can_connect(desktop["id"], phone["id"]))
        self.assertFalse(hub.can_connect(phone["id"], desktop["id"]))
        # 设备列表里能看到自身
        devices = self.client.get("/api/p2p/devices", headers=self.alice_auth).json()["devices"]
        self.assertEqual(len(devices), 3)
        self.assertTrue(any(item["id"] == browser["id"] for item in devices))

    def test_readonly_share_caps_same_account_and_grants(self):
        alice_pc, alice_token = self.register(self.alice_auth, "书房电脑", "desktop")
        alice_phone, _phone_token = self.register(self.alice_auth, "手机", "android")
        shares = self.set_shares(
            alice_pc,
            alice_token,
            [
                {"path": "D:\\ReadOnly", "label": "只读资料", "access": "readonly"},
                {"path": "D:\\Writable", "label": "可写资料"},
            ],
        )
        self.assertEqual(shares[0]["access"], "readonly")
        self.assertEqual(shares[1]["access"], "readwrite")
        readonly_share_id = shares[0]["id"]
        writable_share_id = shares[1]["id"]

        # 同账号设备访问：共享目录权限直接生效
        peers = self.client.get("/api/p2p/peers", headers=self.alice_auth).json()["devices"]
        own = next(item for item in peers if item["id"] == alice_pc["id"])
        by_share = {item["share_id"]: item["access"] for item in own["access"]}
        self.assertEqual(by_share[readonly_share_id], "readonly")
        self.assertEqual(by_share[writable_share_id], "readwrite")
        provider_access = self.client.get(
            f"/api/p2p/peer-access?peer={alice_phone['id']}",
            headers=self.device_headers(alice_pc, alice_token),
        ).json()["access"]
        provider_by_share = {item["share_id"]: item["access"] for item in provider_access}
        self.assertEqual(provider_by_share[readonly_share_id], "readonly")
        self.assertEqual(provider_by_share[writable_share_id], "readwrite")

        # 跨用户授权不能超过共享目录本身的权限
        bob_phone, _bob_token = self.register(self.bob_auth, "Bob 手机", "android")
        denied = self.client.post(
            f"/api/p2p/devices/{alice_pc['id']}/grants",
            json={
                "grantee": "bob",
                "share_id": readonly_share_id,
                "prefix": "",
                "access": "readwrite",
            },
            headers=self.alice_auth,
        )
        self.assertEqual(denied.status_code, 400)
        created = self.client.post(
            f"/api/p2p/devices/{alice_pc['id']}/grants",
            json={
                "grantee": "bob",
                "share_id": readonly_share_id,
                "prefix": "",
                "access": "readonly",
            },
            headers=self.alice_auth,
        )
        self.assertEqual(created.status_code, 201, created.text)
        bob_access = self.client.get(
            f"/api/p2p/peer-access?peer={bob_phone['id']}",
            headers=self.device_headers(alice_pc, alice_token),
        ).json()["access"]
        self.assertEqual(bob_access[0]["access"], "readonly")

        # 共享目录改为只读后，已有读写授权在生效结果里被降级为只读
        writable_grant = self.client.post(
            f"/api/p2p/devices/{alice_pc['id']}/grants",
            json={
                "grantee": "bob",
                "share_id": writable_share_id,
                "prefix": "",
                "access": "readwrite",
            },
            headers=self.alice_auth,
        )
        self.assertEqual(writable_grant.status_code, 201, writable_grant.text)
        self.set_shares(
            alice_pc,
            alice_token,
            [
                {"path": "D:\\ReadOnly", "label": "只读资料", "access": "readonly"},
                {"path": "D:\\Writable", "label": "可写资料", "access": "readonly"},
            ],
        )
        bob_peers = self.client.get("/api/p2p/peers", headers=self.bob_auth).json()["devices"]
        bob_by_share = {item["share_id"]: item["access"] for item in bob_peers[0]["access"]}
        self.assertEqual(bob_by_share[writable_share_id], "readonly")
        # 共享目录调回读写后可再次授予读写
        self.set_shares(
            alice_pc,
            alice_token,
            [
                {"path": "D:\\ReadOnly", "label": "只读资料", "access": "readonly"},
                {"path": "D:\\Writable", "label": "可写资料", "access": "readwrite"},
            ],
        )
        restored = self.client.post(
            f"/api/p2p/devices/{alice_pc['id']}/grants",
            json={
                "grantee": "bob",
                "share_id": writable_share_id,
                "prefix": "",
                "access": "readwrite",
            },
            headers=self.alice_auth,
        )
        self.assertEqual(restored.status_code, 201, restored.text)
        # 非法 access 值仍按校验拒绝
        bad = self.client.put(
            "/api/p2p/me/shares",
            json={"shares": [{"path": "D:\\Bad", "access": "admin"}]},
            headers=self.device_headers(alice_pc, alice_token),
        )
        self.assertEqual(bad.status_code, 400)

    def test_cross_user_grants_and_revoke(self):
        alice_pc, alice_token = self.register(self.alice_auth, "公司电脑", "desktop")
        shares = self.set_shares(
            alice_pc,
            alice_token,
            [
                {"path": "D:\\Project", "label": "项目"},
                {"path": "D:\\Private", "label": "私人"},
            ],
        )
        project_id = shares[0]["id"]
        bob_phone, bob_token = self.register(self.bob_auth, "Bob 手机", "android")

        # 授权前：bob 看不到、无权限
        self.assertEqual(self.client.get("/api/p2p/peers", headers=self.bob_auth).json()["devices"], [])
        denied = self.client.get(
            f"/api/p2p/peer-access?peer={bob_phone['id']}",
            headers=self.device_headers(alice_pc, alice_token),
        )
        self.assertEqual(denied.json()["access"], [])
        self.assertFalse(hub.can_connect(alice_pc["id"], bob_phone["id"]))

        # carol 不存在授权拒绝
        missing = self.client.post(
            f"/api/p2p/devices/{alice_pc['id']}/grants",
            json={"grantee": "nobody", "share_id": project_id, "access": "readonly"},
            headers=self.alice_auth,
        )
        self.assertEqual(missing.status_code, 404)

        created = self.client.post(
            f"/api/p2p/devices/{alice_pc['id']}/grants",
            json={
                "grantee": "bob",
                "share_id": project_id,
                "prefix": "docs\\public",
                "access": "readonly",
            },
            headers=self.alice_auth,
        )
        self.assertEqual(created.status_code, 201, created.text)
        grant = created.json()["grant"]
        self.assertEqual(grant["prefix"], "docs/public")
        self.assertTrue(grant["id"].startswith("grt_"))

        # bob 能看到授权的设备和入口
        peers = self.client.get("/api/p2p/peers", headers=self.bob_auth).json()["devices"]
        self.assertEqual(len(peers), 1)
        self.assertFalse(peers[0]["is_own"])
        self.assertEqual(peers[0]["username"], "alice")
        self.assertEqual(peers[0]["access"][0]["id"], grant["id"])
        self.assertEqual(peers[0]["access"][0]["access"], "readonly")
        self.assertEqual(peers[0]["access"][0]["prefix"], "docs/public")

        # provider 视角的权限
        access = self.client.get(
            f"/api/p2p/peer-access?peer={bob_phone['id']}",
            headers=self.device_headers(alice_pc, alice_token),
        ).json()["access"]
        self.assertEqual(len(access), 1)
        self.assertEqual(access[0]["id"], grant["id"])
        self.assertTrue(hub.can_connect(alice_pc["id"], bob_phone["id"]))

        # 非法前缀/权限
        bad_prefix = self.client.post(
            f"/api/p2p/devices/{alice_pc['id']}/grants",
            json={"grantee": "bob", "share_id": project_id, "prefix": "../secret", "access": "readonly"},
            headers=self.alice_auth,
        )
        self.assertEqual(bad_prefix.status_code, 400)
        bad_access = self.client.post(
            f"/api/p2p/devices/{alice_pc['id']}/grants",
            json={"grantee": "bob", "share_id": project_id, "prefix": "", "access": "admin"},
            headers=self.alice_auth,
        )
        self.assertEqual(bad_access.status_code, 400)

        # 同参数重复创建等于更新权限
        upgraded = self.client.post(
            f"/api/p2p/devices/{alice_pc['id']}/grants",
            json={"grantee": "bob", "share_id": project_id, "prefix": "docs/public", "access": "readwrite"},
            headers=self.alice_auth,
        )
        self.assertEqual(upgraded.status_code, 201)
        self.assertEqual(upgraded.json()["grant"]["id"], grant["id"])
        self.assertEqual(upgraded.json()["grant"]["access"], "readwrite")

        # 列表
        grants = self.client.get(
            f"/api/p2p/devices/{alice_pc['id']}/grants", headers=self.alice_auth
        ).json()["grants"]
        self.assertEqual(len(grants), 1)
        self.assertEqual(grants[0]["share_label"], "项目")

        # 撤销后立即失效
        deleted = self.client.delete(f"/api/p2p/grants/{grant['id']}", headers=self.alice_auth)
        self.assertEqual(deleted.status_code, 200)
        self.assertEqual(self.client.get("/api/p2p/peers", headers=self.bob_auth).json()["devices"], [])
        self.assertFalse(hub.can_connect(alice_pc["id"], bob_phone["id"]))
        # 非所有者不能删除/查看
        other = self.client.get(
            f"/api/p2p/devices/{alice_pc['id']}/grants", headers=self.bob_auth
        )
        self.assertEqual(other.status_code, 404)

    def test_audit_log(self):
        alice_pc, alice_token = self.register(self.alice_auth, "公司电脑", "desktop")
        bob_phone, _bob_token = self.register(self.bob_auth, "Bob 手机", "android")
        shares = self.set_shares(alice_pc, alice_token, [{"path": "D:\\Project", "label": "项目"}])
        self.client.post(
            f"/api/p2p/devices/{alice_pc['id']}/grants",
            json={"grantee": "bob", "share_id": shares[0]["id"], "prefix": "", "access": "readonly"},
            headers=self.alice_auth,
        )
        recorded = self.client.post(
            "/api/p2p/audit",
            json={
                "peer_device": bob_phone["id"],
                "action": "read",
                "share_id": shares[0]["id"],
                "path": "line.txt",
            },
            headers=self.device_headers(alice_pc, alice_token),
        )
        self.assertEqual(recorded.status_code, 200, recorded.text)
        events = self.client.get("/api/p2p/audit", headers=self.alice_auth).json()["events"]
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["actor_username"], "bob")
        self.assertEqual(events[0]["actor_device"], bob_phone["id"])
        self.assertEqual(events[0]["action"], "read")
        # 其他人看不到
        self.assertEqual(
            self.client.get("/api/p2p/audit", headers=self.bob_auth).json()["events"], []
        )


class P2PSignalRelayTests(P2PTestBase):
    def setUp(self):
        super().setUp()
        import socket
        import threading

        import uvicorn

        self.app = FastAPI()
        self.app.include_router(p2p_router)
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        self.port = sock.getsockname()[1]
        sock.close()
        config = uvicorn.Config(self.app, host="127.0.0.1", port=self.port, log_level="error")
        self.server = uvicorn.Server(config)
        self.thread = threading.Thread(target=self.server.run, daemon=True)
        self.thread.start()
        import time

        deadline = time.time() + 5
        while not self.server.started and time.time() < deadline:
            time.sleep(0.02)
        self.assertTrue(self.server.started, "uvicorn 未启动")

    def tearDown(self):
        self.server.should_exit = True
        self.thread.join(timeout=5)
        super().tearDown()

    def ws_url(self, device: dict, token: str) -> str:
        return f"ws://127.0.0.1:{self.port}/api/p2p/ws?device_id={device['id']}&token={token}"

    def test_signal_forwarding_and_relay(self):
        from websockets.sync.client import connect as ws_connect

        alice_pc, alice_token = self.register(self.alice_auth, "公司电脑", "desktop")
        alice_phone, phone_token = self.register(self.alice_auth, "手机", "android")
        self.set_shares(alice_pc, alice_token, [{"path": "D:/Project"}])

        with ws_connect(self.ws_url(alice_pc, alice_token), open_timeout=5) as pc_ws, ws_connect(
            self.ws_url(alice_phone, phone_token), open_timeout=5
        ) as phone_ws:
            import time

            deadline = time.time() + 3
            while time.time() < deadline and not (
                hub.is_online(alice_pc["id"]) and hub.is_online(alice_phone["id"])
            ):
                time.sleep(0.02)
            self.assertTrue(hub.is_online(alice_pc["id"]))
            self.assertTrue(hub.is_online(alice_phone["id"]))

            phone_ws.send(
                json.dumps(
                    {
                        "type": "signal",
                        "to": alice_pc["id"],
                        "session": "s1",
                        "data": {"sdp": {"type": "offer", "sdp": "v=0"}},
                    }
                )
            )
            forwarded = json.loads(pc_ws.recv(timeout=5))
            self.assertEqual(forwarded["type"], "signal")
            self.assertEqual(forwarded["from"], alice_phone["id"])
            self.assertEqual(forwarded["session"], "s1")
            self.assertEqual(forwarded["data"]["sdp"]["type"], "offer")

            # 回传 answer 也允许（关系是对称的）
            pc_ws.send(
                json.dumps(
                    {
                        "type": "signal",
                        "to": alice_phone["id"],
                        "session": "s1",
                        "data": {"sdp": {"type": "answer", "sdp": "v=0"}},
                    }
                )
            )
            reply = json.loads(phone_ws.recv(timeout=5))
            self.assertEqual(reply["from"], alice_pc["id"])
            self.assertEqual(reply["data"]["sdp"]["type"], "answer")

            # 中继二进制帧：同账号转发
            payload = b'{"kind":"req","id":"r1","method":"list"}'
            phone_ws.send(build_relay_frame(alice_pc["id"], payload))
            parsed = parse_relay_incoming(pc_ws.recv(timeout=5))
            self.assertEqual(parsed, (alice_phone["id"], payload))
            pc_ws.send(build_relay_frame(alice_phone["id"], b"pong"))
            back = parse_relay_incoming(phone_ws.recv(timeout=5))
            self.assertEqual(back, (alice_pc["id"], b"pong"))

        import time

        deadline = time.time() + 3
        while time.time() < deadline and hub.is_online(alice_pc["id"]):
            time.sleep(0.02)
        self.assertFalse(hub.is_online(alice_pc["id"]))

    def test_unrelated_user_signal_and_relay_denied(self):
        from websockets.sync.client import connect as ws_connect

        alice_pc, alice_token = self.register(self.alice_auth, "公司电脑", "desktop")
        bob_phone, bob_token = self.register(self.bob_auth, "Bob 手机", "android")
        self.set_shares(alice_pc, alice_token, [{"path": "D:/Project"}])

        with ws_connect(self.ws_url(alice_pc, alice_token), open_timeout=5) as _pc_ws, ws_connect(
            self.ws_url(bob_phone, bob_token), open_timeout=5
        ) as bob_ws:
            import time

            deadline = time.time() + 3
            while time.time() < deadline and not hub.is_online(bob_phone["id"]):
                time.sleep(0.02)
            bob_ws.send(
                json.dumps(
                    {
                        "type": "signal",
                        "to": alice_pc["id"],
                        "session": "s2",
                        "data": {"sdp": {}},
                    }
                )
            )
            denied = json.loads(bob_ws.recv(timeout=5))
            self.assertEqual(denied["type"], "signal-error")
            self.assertIn("无权", denied["error"])

            bob_ws.send(build_relay_frame(alice_pc["id"], b'{"kind":"req","id":"r1"}'))
            relay_denied = json.loads(bob_ws.recv(timeout=5))
            self.assertEqual(relay_denied["type"], "relay-error")

    def test_ws_rejects_invalid_token(self):
        from websockets.exceptions import InvalidStatus

        alice_pc, _token = self.register(self.alice_auth, "公司电脑", "desktop")
        with self.assertRaises((InvalidStatus, Exception)):
            from websockets.sync.client import connect as ws_connect

            with ws_connect(self.ws_url(alice_pc, "wrong"), open_timeout=5):
                pass


class STUNTests(unittest.TestCase):
    def test_binding_request_ipv4(self):
        txid = b"1234567890ab"
        request = struct.pack("!HHI", 0x0001, 0, MAGIC_COOKIE) + txid
        response = handle_stun_packet(request, "203.0.113.5", 54321)
        self.assertIsNotNone(response)
        msg_type, length, cookie = struct.unpack("!HHI", response[:8])
        self.assertEqual(msg_type, 0x0101)
        self.assertEqual(cookie, MAGIC_COOKIE)
        self.assertEqual(response[8:20], txid)
        self.assertEqual(length, len(response) - 20)
        # 解析 XOR-MAPPED-ADDRESS
        attrs = response[20:]
        found = False
        while attrs:
            attr_type, attr_len = struct.unpack("!HH", attrs[:4])
            value = attrs[4 : 4 + attr_len]
            attrs = attrs[4 + attr_len + ((4 - attr_len % 4) % 4) :]
            if attr_type == 0x0020:
                family = value[1]
                port = struct.unpack("!H", value[2:4])[0] ^ (MAGIC_COOKIE >> 16)
                raw = bytes(
                    b ^ c for b, c in zip(value[4:8], struct.pack("!I", MAGIC_COOKIE))
                )
                self.assertEqual(family, 0x01)
                self.assertEqual(port, 54321)
                self.assertEqual(".".join(str(b) for b in raw), "203.0.113.5")
                found = True
        self.assertTrue(found)

    def test_invalid_packets_ignored(self):
        self.assertIsNone(handle_stun_packet(b"short", "1.2.3.4", 1))
        self.assertIsNone(
            handle_stun_packet(
                struct.pack("!HHI", 0x0002, 0, MAGIC_COOKIE) + b"0" * 12, "1.2.3.4", 1
            )
        )
        self.assertIsNone(
            handle_stun_packet(
                struct.pack("!HHI", 0x0001, 0, 0xDEADBEEF) + b"0" * 12, "1.2.3.4", 1
            )
        )


if __name__ == "__main__":
    unittest.main()
