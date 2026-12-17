"""多客户端互联（P2P 隧道与远程文件）服务端模块。

- store：设备、共享目录、跨用户授权、审计的 SQLite 存储
- hub：在线状态、信令转发、WebSocket 中继
- api：/api/p2p/* 接口与 WebSocket 入口
- stun：极简 STUN Binding 服务（UDP），供客户端 ICE 发现公网地址
"""

from . import store, hub

__all__ = ["store", "hub"]
