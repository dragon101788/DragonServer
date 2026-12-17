"""极简 STUN（RFC 5389）Binding 服务。

只实现客户端 ICE 需要的 Binding Request → Binding Success Response，
返回 XOR-MAPPED-ADDRESS（同时附带旧版 MAPPED-ADDRESS）。不处理认证、转发。
"""

from __future__ import annotations

import asyncio
import ipaddress
import os
import struct
from typing import Optional

MAGIC_COOKIE = 0x2112A442
BINDING_REQUEST = 0x0001
BINDING_SUCCESS = 0x0101
ATTR_MAPPED_ADDRESS = 0x0001
ATTR_XOR_MAPPED_ADDRESS = 0x0020

DEFAULT_PORT = 3478


def _mapped_attr(attr_type: int, ip: str, port: int, txid: bytes, xor: bool) -> bytes:
    address = ipaddress.ip_address(ip)
    if address.version == 4:
        raw = address.packed
        if xor:
            raw = bytes(b ^ c for b, c in zip(raw, struct.pack("!I", MAGIC_COOKIE)))
            port_value = port ^ (MAGIC_COOKIE >> 16)
        else:
            port_value = port
        value = struct.pack("!BBH", 0, 0x01, port_value) + raw
    else:
        raw = address.packed
        if xor:
            mask = struct.pack("!I", MAGIC_COOKIE) + txid
            raw = bytes(b ^ c for b, c in zip(raw, mask))
            port_value = port ^ (MAGIC_COOKIE >> 16)
        else:
            port_value = port
        value = struct.pack("!BBH", 0, 0x02, port_value) + raw
    padding = b"\x00" * ((4 - len(value) % 4) % 4)
    return struct.pack("!HH", attr_type, len(value)) + value + padding


def handle_stun_packet(data: bytes, host: str, port: int) -> Optional[bytes]:
    """解析单个 UDP 包，是合法的 Binding Request 时返回响应字节。"""
    if not isinstance(data, (bytes, bytearray)) or len(data) < 20:
        return None
    msg_type, length, cookie = struct.unpack("!HHI", bytes(data[:8]))
    if msg_type != BINDING_REQUEST or cookie != MAGIC_COOKIE:
        return None
    if length % 4 != 0 or 20 + length > len(data):
        return None
    txid = bytes(data[8:20])
    attrs = (
        _mapped_attr(ATTR_XOR_MAPPED_ADDRESS, host, port, txid, xor=True)
        + _mapped_attr(ATTR_MAPPED_ADDRESS, host, port, txid, xor=False)
    )
    header = struct.pack("!HHI", BINDING_SUCCESS, len(attrs), MAGIC_COOKIE) + txid
    return header + attrs


class _StunProtocol(asyncio.DatagramProtocol):
    def connection_made(self, transport) -> None:
        self.transport = transport

    def datagram_received(self, data: bytes, addr) -> None:
        if not addr:
            return
        host, port = addr[0], addr[1]
        try:
            response = handle_stun_packet(data, host, port)
        except Exception:
            response = None
        if response:
            try:
                self.transport.sendto(response, addr)
            except Exception:
                pass


async def start_stun_server(
    host: Optional[str] = None, port: Optional[int] = None
) -> Optional[asyncio.DatagramTransport]:
    """启动 UDP STUN 服务；端口被占用等情况返回 None（不阻塞主服务启动）。"""
    if port is None:
        raw_port = str(os.environ.get("DRAGON_P2P_STUN_PORT", str(DEFAULT_PORT))).strip()
        try:
            port = int(raw_port)
        except ValueError:
            port = DEFAULT_PORT
    if port <= 0:
        return None
    if not host:
        host = str(os.environ.get("DRAGON_P2P_STUN_BIND", "0.0.0.0")).strip() or "0.0.0.0"
    loop = asyncio.get_running_loop()
    try:
        transport, _protocol = await loop.create_datagram_endpoint(
            _StunProtocol, local_addr=(host, port)
        )
        return transport
    except OSError as exc:
        print(f"[p2p-stun] 启动失败（{host}:{port}）: {exc}")
        return None


def stop_stun_server(transport: Optional[asyncio.DatagramTransport]) -> None:
    if transport is not None:
        try:
            transport.close()
        except Exception:
            pass
